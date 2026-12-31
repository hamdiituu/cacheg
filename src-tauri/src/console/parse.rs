use crate::error::{AppError, Result};

pub(super) const LINE_LIMIT: usize = 128 * 1024;
const ARG_LIMIT: usize = 256;

pub(super) fn line(source: &str) -> Result<Vec<Vec<u8>>> {
    if source.len() > LINE_LIMIT || source.contains(['\r', '\n', '\0']) {
        return Err(AppError::validation("Enter one command of at most 128 KiB. Use escapes for control bytes."));
    }
    let mut input = source.bytes().peekable();
    let mut args = Vec::new();
    while input.peek().is_some() {
        if input.next_if(u8::is_ascii_whitespace).is_some() {
            continue;
        }
        if args.len() == ARG_LIMIT {
            return Err(AppError::validation("A command can contain at most 256 arguments."));
        }
        let mut word = Vec::new();
        let mut quote = None;
        while let Some(byte) = input.next() {
            match (quote, byte) {
                (None, b'"' | b'\'') => quote = Some(byte),
                (Some(open), close) if open == close => {
                    if input.peek().is_some_and(|next| !next.is_ascii_whitespace()) {
                        return Err(AppError::validation("A closing quote must end its argument."));
                    }
                    quote = None;
                    break;
                }
                (Some(b'\''), b'\\') if input.next_if_eq(&b'\'').is_some() => word.push(b'\''),
                (Some(b'"'), b'\\') => match input.next() {
                    Some(b'x') => {
                        let digit = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
                        let high = input.next().and_then(digit);
                        let low = input.next().and_then(digit);
                        let (Some(high), Some(low)) = (high, low) else {
                            return Err(AppError::validation("A hex escape needs exactly two hex digits."));
                        };
                        word.push(high * 16 + low);
                    }
                    Some(byte) => word.push(match byte {
                        b'n' => b'\n',
                        b'r' => b'\r',
                        b't' => b'\t',
                        b'b' => 8,
                        b'a' => 7,
                        other => other,
                    }),
                    None => return Err(AppError::validation("Unclosed quote.")),
                },
                (None, byte) if byte.is_ascii_whitespace() => break,
                (_, byte) => word.push(byte),
            }
        }
        if quote.is_some() {
            return Err(AppError::validation("Unclosed quote."));
        }
        args.push(word);
    }
    Ok(args)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redis_cli_arguments_preserve_exact_bytes() {
        assert_eq!(
            line(r#"  SeT "a\x00\xff" 'it\'s' "" prefix" space" "#).unwrap(),
            [b"SeT".as_slice(), b"a\0\xff", b"it's", b"", b"prefix space"],
        );
        assert_eq!(line(r#"ECHO '\x20' \x20"#).unwrap()[1..], [b"\\x20", b"\\x20"]);
        for invalid in [r#"GET "oops"#, "GET 'oops", r#"GET "x"y"#, r#"GET "\xQ1""#, "GET x\nPING"] {
            assert!(line(invalid).is_err());
        }
    }
}
