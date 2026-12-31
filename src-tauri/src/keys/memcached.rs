use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use super::{KeyMetadata, Ttl, invalid_reply};
use crate::error::{AppError, Category, Result};
use crate::servers;

const MAX_LINE: usize = 2048;

pub(super) struct Dump {
    reader: BufReader<TcpStream>,
    line: Vec<u8>,
}

pub(super) enum Record {
    Key(Vec<u8>, KeyMetadata),
    End,
    Acknowledged,
}

impl Dump {
    pub(super) async fn open(address: &str) -> Result<Self> {
        let mut socket = connect(address).await?;
        // Reset a cancelled stream so the crawler releases its socket even when
        // its send buffer is full and no more pages are requested.
        socket.set_zero_linger().map_err(|_| servers::dropped())?;
        socket.write_all(b"lru_crawler metadump all\r\n").await.map_err(|_| servers::dropped())?;
        Ok(Self { reader: BufReader::new(socket), line: Vec::new() })
    }

    pub(super) async fn next(&mut self) -> Result<Record> {
        parse_dump(read_line(&mut self.reader, &mut self.line).await?)
    }
}

async fn connect(address: &str) -> Result<TcpStream> {
    TcpStream::connect(address).await.map_err(|_| servers::dropped())
}

async fn read_line<'a>(reader: &mut BufReader<TcpStream>, buffer: &'a mut Vec<u8>) -> Result<&'a [u8]> {
    buffer.clear();
    let len = reader.take((MAX_LINE + 1) as u64).read_until(b'\n', buffer).await.map_err(|_| servers::dropped())?;
    if len > MAX_LINE {
        return Err(invalid_reply());
    }
    let line = buffer.strip_suffix(b"\n").ok_or_else(servers::dropped)?;
    Ok(line.strip_suffix(b"\r").unwrap_or(line))
}

fn parse_dump(line: &[u8]) -> Result<Record> {
    match line {
        b"END" => return Ok(Record::End),
        b"OK" => return Ok(Record::Acknowledged),
        _ if line.starts_with(b"NOTSTARTED") => return Ok(Record::End),
        _ if line.starts_with(b"BUSY") || line.starts_with(b"ERROR locked") => {
            return Err(AppError::new(
                Category::ListingBusy,
                "Memcached is already running a crawler dump. Try again or open a key by name.",
            ));
        }
        _ if line.starts_with(b"ERROR") || line.starts_with(b"CLIENT_ERROR") || line.starts_with(b"SERVER_ERROR") => {
            return Err(AppError::new(
                Category::ListingRefused,
                "Memcached refused the key dump. Check whether the crawler and dumps are enabled, or open a key by name.",
            ));
        }
        _ => {}
    }
    let mut parts = line.split(|&byte| byte == b' ');
    let key = parts.next().and_then(|part| part.strip_prefix(b"key=")).ok_or_else(invalid_reply)?;
    let key = percent_decode(key)?;
    if key.is_empty() || key.len() > 250 {
        return Err(invalid_reply());
    }
    let mut expires = None;
    let mut size = None;
    for part in parts {
        if let Some(exp) = part.strip_prefix(b"exp=") {
            expires = number::<i64>(exp);
        } else if let Some(bytes) = part.strip_prefix(b"size=") {
            size = number(bytes);
        }
    }
    let ttl = match expires {
        Some(-1) => Ttl::Persistent,
        Some(epoch) if epoch >= 0 => Ttl::ExpiresAt((epoch as u64).saturating_mul(1000)),
        _ => Ttl::Unavailable,
    };
    Ok(Record::Key(key, KeyMetadata { kind: "item".into(), ttl, size, size_kind: "item", exists: true }))
}

fn percent_decode(encoded: &[u8]) -> Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut encoded = encoded.iter().copied();
    while let Some(byte) = encoded.next() {
        let byte = if byte == b'%' {
            let high = encoded.next().and_then(hex).ok_or_else(invalid_reply)?;
            let low = encoded.next().and_then(hex).ok_or_else(invalid_reply)?;
            high * 16 + low
        } else {
            byte
        };
        bytes.push(byte);
    }
    Ok(bytes)
}

fn hex(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|n| n as u8)
}

fn number<T: std::str::FromStr>(bytes: &[u8]) -> Option<T> {
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

pub(super) async fn inspect(address: &str, key: &[u8], encoded: &str) -> Result<KeyMetadata> {
    if !(1..=250).contains(&key.len()) {
        return Err(AppError::validation("A Memcached key must contain between 1 and 250 bytes."));
    }
    let binary = key.iter().any(|&byte| byte <= b' ' || byte == 0x7f);
    if binary && encoded.len() > 250 {
        return Err(AppError::validation("This binary name is too long for Memcached's metadata command."));
    }
    let mut command = b"mg ".to_vec();
    if binary {
        command.extend_from_slice(encoded.as_bytes());
        command.extend_from_slice(b" b");
    } else {
        command.extend_from_slice(key);
    }
    command.extend_from_slice(b" s t u\r\n");
    let mut socket = connect(address).await?;
    socket.write_all(&command).await.map_err(|_| servers::dropped())?;
    let mut reader = BufReader::new(socket);
    let mut buffer = Vec::new();
    let line = read_line(&mut reader, &mut buffer).await?;
    if line == b"EN" {
        return Ok(KeyMetadata::missing());
    }
    let Some(tokens) = line.strip_prefix(b"HD") else {
        return Err(AppError::new(Category::ListingRefused, "Memcached did not allow the key metadata request."));
    };
    let mut info =
        KeyMetadata { kind: "item".into(), ttl: Ttl::Unavailable, size: None, size_kind: "value", exists: true };
    for part in tokens.split(|&byte| byte == b' ') {
        match part {
            [b's', size @ ..] => info.size = number(size),
            [b't', ttl @ ..] => {
                if let Some(ttl) = number::<i64>(ttl) {
                    info.ttl = Ttl::seconds(ttl);
                }
            }
            _ => {}
        }
    }
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dump_preserves_percent_plus_binary_and_control_bytes() {
        let Record::Key(key, metadata) = parse_dump(b"key=a+b%3a%00%ff%25%20 exp=-1 la=1 size=80").unwrap() else {
            panic!("expected key");
        };
        assert_eq!(key, b"a+b:\x00\xff% ");
        assert_eq!(metadata.ttl, Ttl::Persistent);
        assert_eq!(metadata.size, Some(80));
        assert!(parse_dump(b"key=%G1 exp=-1").is_err());
        assert!(parse_dump(b"key=%f exp=-1").is_err());
        assert!(matches!(parse_dump(b"OK"), Ok(Record::Acknowledged)));
        assert!(matches!(parse_dump(b"END"), Ok(Record::End)));
        assert_eq!(
            parse_dump(b"BUSY currently processing crawler request").err().unwrap().category,
            Category::ListingBusy
        );
        assert_eq!(parse_dump(b"ERROR metadump not allowed").err().unwrap().category, Category::ListingRefused);
    }
}
