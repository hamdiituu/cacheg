use std::io::{self, BufRead, Read as _};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;

use crate::keys::values::resp::Connection;

pub(super) const BYTES: usize = 256 * 1024;
const NODES: usize = 4096;
const DEPTH: usize = 16;
const HEADER: usize = 8192;

#[derive(Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub(crate) enum Reply {
    Nil,
    Text(String),
    Binary(String),
    Number(String),
    Boolean(bool),
    Error(String),
    Array(Vec<Reply>),
    Map(Vec<(Reply, Reply)>),
    Set(Vec<Reply>),
}

impl Reply {
    pub(super) fn data(bytes: Vec<u8>) -> Self {
        match String::from_utf8(bytes) {
            Ok(text) if text.chars().all(|ch| !ch.is_control() || matches!(ch, '\t' | '\n' | '\r')) => Self::Text(text),
            Ok(text) => Self::Binary(STANDARD.encode(text)),
            Err(error) => Self::Binary(STANDARD.encode(error.into_bytes())),
        }
    }

    pub(crate) fn text(&self) -> Option<&str> {
        if let Self::Text(text) = self { Some(text) } else { None }
    }

    pub(super) fn items(&self) -> Option<&[Self]> {
        if let Self::Array(items) | Self::Set(items) = self { Some(items) } else { None }
    }

    pub(crate) fn pairs(&self) -> Option<Vec<(&Self, &Self)>> {
        match self {
            Self::Map(pairs) => Some(pairs.iter().map(|(key, value)| (key, value)).collect()),
            Self::Array(items) if items.len() % 2 == 0 => {
                Some(items.as_chunks::<2>().0.iter().map(|[key, value]| (key, value)).collect())
            }
            _ => None,
        }
    }

    pub(super) fn failed(&self) -> bool {
        match self {
            Self::Error(_) => true,
            Self::Array(items) | Self::Set(items) => items.iter().any(Self::failed),
            Self::Map(entries) => entries.iter().any(|(key, value)| key.failed() || value.failed()),
            _ => false,
        }
    }
}

pub(crate) enum Problem {
    Lost,
    Limit,
}

impl From<io::Error> for Problem {
    fn from(_: io::Error) -> Self {
        Self::Lost
    }
}

pub(crate) type ReadResult<T> = std::result::Result<T, Problem>;

pub(crate) struct Reader<'a> {
    input: &'a mut dyn BufRead,
    bytes: usize,
    nodes: usize,
}

impl Reader<'_> {
    pub(super) fn charge_nodes(&mut self, count: usize) -> ReadResult<()> {
        self.nodes = self.nodes.checked_sub(count).ok_or(Problem::Limit)?;
        Ok(())
    }

    fn charge_bytes(&mut self, count: usize) -> ReadResult<()> {
        self.bytes = self.bytes.checked_sub(count).ok_or(Problem::Limit)?;
        Ok(())
    }

    pub(super) fn header(&mut self) -> ReadResult<Vec<u8>> {
        let limit = HEADER.min(self.bytes);
        let mut line = Vec::new();
        let len = (&mut *self.input).take(limit as u64 + 1).read_until(b'\n', &mut line)?;
        self.charge_bytes(len)?;
        if len > HEADER {
            return Err(Problem::Limit);
        }
        if !line.ends_with(b"\r\n") {
            return Err(Problem::Lost);
        }
        line.truncate(len - 2);
        Ok(line)
    }

    pub(super) fn body(&mut self, size: usize) -> ReadResult<Vec<u8>> {
        self.charge_bytes(size)?;
        self.charge_bytes(2)?;
        let mut bytes = vec![0; size];
        let mut end = [0; 2];
        self.input.read_exact(&mut bytes)?;
        self.input.read_exact(&mut end)?;
        if end != *b"\r\n" {
            return Err(Problem::Lost);
        }
        Ok(bytes)
    }

    fn resp(&mut self, depth: usize) -> ReadResult<Reply> {
        if depth > DEPTH {
            return Err(Problem::Limit);
        }
        self.charge_nodes(1)?;
        let line = self.header()?;
        let (kind, body) = line.split_first().ok_or(Problem::Lost)?;
        match kind {
            b'+' => Ok(Reply::data(body.to_vec())),
            b'-' => Ok(error(body)),
            b':' | b',' | b'(' => {
                let number = std::str::from_utf8(body).map_err(|_| Problem::Lost)?;
                if !number.bytes().all(|byte| b"0123456789-+.eEinfNaAN".contains(&byte)) || number.is_empty() {
                    return Err(Problem::Lost);
                }
                Ok(Reply::Number(number.to_owned()))
            }
            b'_' if body.is_empty() => Ok(Reply::Nil),
            b'#' if matches!(body, b"t" | b"f") => Ok(Reply::Boolean(body == b"t")),
            b'$' | b'*' if body == b"-1" => Ok(Reply::Nil),
            b'$' | b'=' | b'!' => {
                let mut bytes = self.body(number(body)?)?;
                if *kind == b'!' {
                    return Ok(error(&bytes));
                }
                if *kind == b'=' {
                    if bytes.get(3) != Some(&b':') {
                        return Err(Problem::Lost);
                    }
                    bytes.drain(..4);
                }
                Ok(Reply::data(bytes))
            }
            b'*' | b'~' | b'%' => {
                let count: usize = number(body)?;
                let is_map = *kind == b'%';
                if count > self.nodes / if is_map { 2 } else { 1 } {
                    return Err(Problem::Limit);
                }
                if is_map {
                    let mut pairs = Vec::with_capacity(count);
                    for _ in 0..count {
                        pairs.push((self.resp(depth + 1)?, self.resp(depth + 1)?));
                    }
                    return Ok(Reply::Map(pairs));
                }
                let items = (0..count).map(|_| self.resp(depth + 1)).collect::<ReadResult<Vec<_>>>()?;
                Ok(if *kind == b'~' { Reply::Set(items) } else { Reply::Array(items) })
            }
            _ => Err(Problem::Lost),
        }
    }
}

/// Known refusals get advice. Others keep the server's words: a reply only ever
/// reaches the console that asked for it.
pub(super) fn error(body: &[u8]) -> Reply {
    let advice = match body.split(|&byte| byte == b' ').next().unwrap_or_default() {
        b"NOAUTH" => "Authentication required. Change the login in the connection profile.",
        b"MOVED" | b"ASK" => "The key is on another cluster node. The console does not follow redirects.",
        _ => return Reply::Error(clean(body)),
    };
    Reply::Error(advice.into())
}

pub(super) fn clean(body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body);
    text.chars().filter(|ch| !ch.is_control()).take(1024).collect()
}

pub(super) fn number<T: std::str::FromStr>(bytes: &[u8]) -> ReadResult<T> {
    std::str::from_utf8(bytes).ok().and_then(|text| text.parse().ok()).ok_or(Problem::Lost)
}

pub(super) fn exchange<T>(
    connection: &mut Connection,
    bytes: &[u8],
    timeout: Duration,
    budget: (usize, usize),
    parse: impl FnOnce(&mut Reader<'_>) -> ReadResult<T>,
) -> ReadResult<T> {
    connection.exchange(bytes, timeout, |input| parse(&mut Reader { input, bytes: budget.0, nodes: budget.1 }))?
}

pub(crate) fn redis(connection: &mut Connection, command: &redis::Cmd, timeout: Duration) -> ReadResult<Reply> {
    redis_with_budget(connection, command, timeout, (BYTES, NODES))
}

pub(super) fn redis_with_budget(
    connection: &mut Connection,
    command: &redis::Cmd,
    timeout: Duration,
    budget: (usize, usize),
) -> ReadResult<Reply> {
    exchange(connection, &command.get_packed_command(), timeout, budget, |reader| reader.resp(0))
}

pub(crate) fn memcached(
    connection: &mut Connection,
    request: &[u8],
    timeout: Duration,
    parse: impl FnOnce(&mut Reader<'_>) -> ReadResult<Reply>,
) -> ReadResult<Reply> {
    exchange(connection, request, timeout, (BYTES, NODES), parse)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(mut input: &[u8]) -> ReadResult<Reply> {
        Reader { input: &mut input, bytes: BYTES, nodes: NODES }.resp(0)
    }

    #[test]
    fn decodes_nested_resp3_and_keeps_errors_apart() {
        let result =
            read(b"%1\r\n+k\r\n~2\r\n*3\r\n$3\r\n\0\xffx\r\n_\r\n,1.2\r\n-NOPERM private-key\r\n").ok().unwrap();
        assert!(result.failed());
        assert_eq!(serde_json::to_value(result).unwrap()["value"][0][1]["value"][0]["value"][0]["value"], "AP94");
        assert!(matches!(read(b"!13\r\nERR raw\x1bvalue\r\n"), Ok(Reply::Error(text)) if text == "ERR rawvalue"));
    }

    #[test]
    fn refuses_announced_bytes_nodes_and_depth_before_reading_the_rest() {
        assert!(matches!(read(b"$1000000000\r\n"), Err(Problem::Limit)));
        assert!(matches!(read(b"%3000\r\n"), Err(Problem::Limit)));
        assert!(matches!(read(b"*1\r\n".repeat(DEPTH + 1).as_slice()), Err(Problem::Limit)));
        assert!(matches!(read(b"$3\r\nx"), Err(Problem::Lost)));
        assert!(matches!(read(&vec![b'x'; HEADER + 2]), Err(Problem::Limit)));
    }
}
