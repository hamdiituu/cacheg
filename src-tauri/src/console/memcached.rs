use super::reply::{self, Problem, ReadResult, Reader, Reply};
use super::rules::{self, MEMCACHED_READ, MEMCACHED_WRITE};
use crate::error::{AppError, Result};

pub(crate) struct Request {
    pub(crate) bytes: Vec<u8>,
    pub(super) label: String,
    pub(super) read: bool,
    pub(super) confirm: bool,
    response: Response,
}

enum Response {
    One,
    Meta,
    Values,
    Stats,
}

impl Request {
    pub(crate) fn response(&self, reader: &mut Reader<'_>) -> ReadResult<Reply> {
        match self.response {
            Response::One => {
                let header = reader.header()?;
                Ok(one(header))
            }
            Response::Meta => {
                let header = reader.header()?;
                if header.starts_with(b"VA ") { item(reader, header, 1) } else { Ok(one(header)) }
            }
            Response::Values | Response::Stats => {
                let mut items = Vec::new();
                let mut stats = Vec::new();
                loop {
                    let header = reader.header()?;
                    if header == b"END" {
                        return Ok(match self.response {
                            Response::Values => Reply::Array(items),
                            _ => Reply::Map(stats),
                        });
                    }
                    if let Some(error) = error(&header) {
                        return Ok(error);
                    }
                    match self.response {
                        Response::Values if header.starts_with(b"VALUE ") => {
                            items.push(item(reader, header, 3)?);
                        }
                        Response::Stats => {
                            let mut parts = header.splitn(3, |&byte| byte == b' ');
                            if let (Some(b"STAT"), Some(key), Some(value)) = (parts.next(), parts.next(), parts.next())
                            {
                                reader.charge_nodes(2)?;
                                stats.push((Reply::data(key.to_vec()), scalar(value)));
                            } else {
                                return Err(Problem::Lost);
                            }
                        }
                        _ => return Err(Problem::Lost),
                    }
                }
            }
        }
    }
}

fn item(reader: &mut Reader<'_>, header: Vec<u8>, index: usize) -> ReadResult<Reply> {
    reader.charge_nodes(5)?;
    let size = header.split(|&byte| byte == b' ').nth(index).ok_or(Problem::Lost)?;
    let body = reader.body(reply::number(size)?)?;
    Ok(Reply::Map(vec![
        (Reply::Text("Header".into()), Reply::data(header)),
        (Reply::Text("Value".into()), Reply::data(body)),
    ]))
}

fn scalar(bytes: &[u8]) -> Reply {
    if !bytes.is_empty() && bytes.iter().all(u8::is_ascii_digit) {
        Reply::Number(String::from_utf8_lossy(bytes).into_owned())
    } else {
        Reply::data(bytes.to_vec())
    }
}

fn error(header: &[u8]) -> Option<Reply> {
    match header.split(|&byte| byte == b' ').next()? {
        b"CLIENT_ERROR" | b"SERVER_ERROR" | b"ERROR" => Some(Reply::Error(reply::clean(header))),
        b"NOT_STORED" => Some(Reply::Error("Memcached did not store the item (NOT_STORED).".into())),
        b"EXISTS" => Some(Reply::Error("The item's CAS token changed (EXISTS).".into())),
        b"NOT_FOUND" => Some(Reply::Error("The item was not found (NOT_FOUND).".into())),
        _ => None,
    }
}

fn one(header: Vec<u8>) -> Reply {
    error(&header).unwrap_or_else(|| if header == b"EN" { Reply::Nil } else { scalar(&header) })
}

pub(crate) fn request(args: &[Vec<u8>]) -> Result<Request> {
    let invalid = || {
        AppError::validation(
            "Invalid Memcached arguments. Keys and protocol arguments cannot contain spaces or control bytes.",
        )
    };
    let command = args.first().and_then(|arg| rules::name(arg)).ok_or_else(invalid)?.to_ascii_lowercase();
    let params = &args[1..];
    let mut body = None;
    let mut read = rules::contains(MEMCACHED_READ, &command);
    let mut confirm = command == "flush_all";
    let response = match command.as_str() {
        "get" | "gets" if !params.is_empty() && params.iter().all(|arg| key(arg)) => Response::Values,
        "version" if params.is_empty() => Response::One,
        "stats" => match params {
            [] => Response::Stats,
            [option] if matches!(option.as_slice(), b"items" | b"slabs" | b"settings" | b"conns") => Response::Stats,
            [option] if option == b"reset" => {
                confirm = true;
                read = false;
                Response::One
            }
            _ => return Err(AppError::validation("Use stats alone or with items, slabs, settings, conns or reset.")),
        },
        "flush_all" if params.is_empty() || (params.len() == 1 && uint::<u32>(&params[0])) => Response::One,
        "set" | "add" | "replace" | "append" | "prepend" | "cas" => {
            let [name, flags, expiry, rest @ ..] = params else { return Err(storage_syntax()) };
            let (cas, value) = match rest {
                [value] if command != "cas" => (None, value),
                [cas, value] if command == "cas" && uint::<u64>(cas) => (Some(cas.as_slice()), value),
                _ => return Err(storage_syntax()),
            };
            if !key(name) || !uint::<u64>(flags) || !uint::<u32>(expiry) {
                return Err(invalid());
            }
            body = Some((3, value.as_slice(), cas));
            Response::One
        }
        "delete" | "me" if params.len() == 1 && key(&params[0]) => Response::One,
        "incr" | "decr" | "touch" if params.len() == 2 && key(&params[0]) && uint::<u64>(&params[1]) => Response::One,
        "mg" | "md" | "ma" | "ms" => {
            let [name, rest @ ..] = params else { return Err(invalid()) };
            let (flags, value) = if command == "ms" {
                let (value, flags) = rest.split_last().ok_or_else(storage_syntax)?;
                (flags, Some(value))
            } else {
                (rest, None)
            };
            if !key(name) {
                return Err(invalid());
            }
            let (empty, numeric, opaque): (&[u8], &[u8], &[u8]) = match command.as_str() {
                "mg" => (b"bctvslhufk", b"NRT", b"O"),
                "md" => (b"bIk", b"CTx", b"O"),
                "ma" => (b"bkv", b"CDJNT", b"MO"),
                _ => (b"bkcs", b"CFT", b"MO"),
            };
            let mut seen = [false; 128];
            for flag in flags {
                let Some((&kind, rest)) = flag.split_first() else { return Err(invalid()) };
                if !argument(flag)
                    || kind >= 128
                    || seen[kind as usize]
                    || !(empty.contains(&kind) && rest.is_empty()
                        || numeric.contains(&kind) && uint::<u64>(rest)
                        || opaque.contains(&kind) && !rest.is_empty())
                {
                    return Err(AppError::validation(
                        "This meta flag is unavailable or has invalid arguments. Quiet replies are disabled.",
                    ));
                }
                seen[kind as usize] = true;
            }
            if command == "mg" && flags.iter().any(|flag| b"NRT".contains(&flag[0])) {
                read = false;
            }
            if let Some(value) = value {
                body = Some((1, value.as_slice(), None));
            }
            Response::Meta
        }
        "quit" | "watch" | "shutdown" => {
            return Err(AppError::validation("This command closes or takes over the connection."));
        }
        _ if rules::contains(MEMCACHED_READ, &command) || rules::contains(MEMCACHED_WRITE, &command) => {
            return Err(invalid());
        }
        _ => return Err(AppError::validation("This command is outside the Memcached console's supported list.")),
    };

    let mut bytes = command.as_bytes().to_vec();
    let header_len = params.len() - usize::from(body.is_some());
    for (index, arg) in params[..header_len].iter().enumerate() {
        if let Some((position, value, cas)) = body.filter(|(position, _, _)| *position == index) {
            debug_assert_eq!(position, index);
            word(&mut bytes, value.len().to_string().as_bytes());
            if let Some(cas) = cas {
                word(&mut bytes, cas);
                break;
            }
        }
        word(&mut bytes, arg);
    }
    if let Some((position, value, _)) = body
        && position == header_len
    {
        word(&mut bytes, value.len().to_string().as_bytes());
    }
    bytes.extend_from_slice(b"\r\n");
    if let Some((_, value, _)) = body {
        bytes.extend_from_slice(value);
        bytes.extend_from_slice(b"\r\n");
    }
    let label = if command == "stats" && confirm { "stats reset".to_owned() } else { command };
    Ok(Request { bytes, label, read, confirm, response })
}

fn key(bytes: &[u8]) -> bool {
    bytes.len() <= 250 && argument(bytes)
}

fn argument(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(|byte| *byte > b' ' && *byte != 127)
}

fn word(command: &mut Vec<u8>, bytes: &[u8]) {
    command.push(b' ');
    command.extend_from_slice(bytes);
}

fn uint<T: std::str::FromStr>(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(u8::is_ascii_digit) && reply::number::<T>(bytes).is_ok()
}

fn storage_syntax() -> AppError {
    AppError::validation(
        "Use set/add/replace/append/prepend key flags expiry value, cas key flags expiry token value, or ms key [flags] value.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::console::parse;

    #[test]
    fn length_is_derived_and_header_tokens_cannot_add_commands() {
        let build = |text: &str| request(&parse::line(text).unwrap());
        assert_eq!(
            build(r#"SeT key 0 0 "a\x00\x0d\x0aflush_all""#).unwrap().bytes,
            b"set key 0 0 13\r\na\0\r\nflush_all\r\n"
        );
        assert_eq!(build("cas key 7 0 9 abc").unwrap().bytes, b"cas key 7 0 3 9\r\nabc\r\n");
        assert_eq!(build(r#"ms key F2 """#).unwrap().bytes, b"ms key 0 F2\r\n\r\n");
        for bad in
            [r#"get "a\x0d\x0aflush_all""#, "set key 0 0 2 hi", "delete key noreply", "md key q", r#"mg key "O\x0a""#]
        {
            assert!(build(bad).is_err(), "{bad}");
        }
        assert!(build("mg key u v").unwrap().read);
        for flag in ["N0", "R1", "T2"] {
            assert!(!build(&format!("mg key {flag}")).unwrap().read);
        }
        assert!(build("stats reset").is_ok_and(|line| line.confirm && !line.read));
    }
}
