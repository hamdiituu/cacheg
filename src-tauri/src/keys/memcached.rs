use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use super::values::write::{self, Action, Expiry, Input, Kind};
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

/// The connection that stays open to check that the server still answers.
pub(crate) struct Session {
    reader: BufReader<TcpStream>,
    line: Vec<u8>,
}

impl Session {
    pub(crate) fn new(socket: TcpStream) -> Self {
        Self { reader: BufReader::new(socket), line: Vec::new() }
    }

    pub(crate) async fn version(&mut self) -> Result<String> {
        self.reader.write_all(b"version\r\n").await.map_err(|_| servers::dropped())?;
        let line = read_line(&mut self.reader, &mut self.line).await?;
        let version = line.strip_prefix(b"VERSION ").ok_or_else(invalid_reply)?;
        String::from_utf8(version.to_vec()).map_err(|_| invalid_reply())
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

fn binary_key(key: &[u8]) -> bool {
    key.iter().any(|&byte| byte <= b' ' || byte == 0x7f)
}

fn metaget(key: &[u8], encoded: &str, options: &[u8]) -> Result<Vec<u8>> {
    if !(1..=250).contains(&key.len()) {
        return Err(AppError::validation("A Memcached key must contain between 1 and 250 bytes."));
    }
    let binary = binary_key(key);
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
    command.extend_from_slice(options);
    command.extend_from_slice(b" u\r\n");
    Ok(command)
}

fn metadata(tokens: &[u8]) -> (KeyMetadata, u64) {
    let mut info =
        KeyMetadata { kind: "item".into(), ttl: Ttl::Unavailable, size: None, size_kind: "value", exists: true };
    let mut flags = 0;
    for part in tokens.split(|&byte| byte == b' ') {
        match part {
            [b's', size @ ..] => info.size = number(size),
            [b't', ttl @ ..] => {
                if let Some(ttl) = number::<i64>(ttl) {
                    info.ttl = match Ttl::seconds(ttl) {
                        Ttl::ExpiresAt(ms) => Ttl::EstimatedAt(ms),
                        ttl => ttl,
                    };
                }
            }
            [b'f', value @ ..] => flags = number(value).unwrap_or(0),
            _ => {}
        }
    }
    (info, flags)
}

pub(super) async fn inspect(address: &str, key: &[u8], encoded: &str) -> Result<KeyMetadata> {
    let mut reader = BufReader::new(connect(address).await?);
    reader.get_mut().write_all(&metaget(key, encoded, b" s t")?).await.map_err(|_| servers::dropped())?;
    let mut buffer = Vec::new();
    let line = read_line(&mut reader, &mut buffer).await?;
    if line == b"EN" {
        return Ok(KeyMetadata::missing());
    }
    let tokens = line.strip_prefix(b"HD").ok_or_else(value_refused)?;
    Ok(metadata(tokens).0)
}

pub(crate) struct Item {
    pub(super) metadata: KeyMetadata,
    pub(super) flags: u64,
    pub(super) bytes: Option<Vec<u8>>,
    pub(super) cas: Option<u64>,
}

pub(super) async fn read_value(address: &str, key: &[u8], limit: usize, exact: bool) -> Result<Option<Item>> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let encoded = STANDARD.encode(key);
    let mut reader = BufReader::new(connect(address).await?);
    let mut buffer = Vec::new();
    reader.get_mut().write_all(&metaget(key, &encoded, b" s t f")?).await.map_err(|_| servers::dropped())?;
    let line = read_line(&mut reader, &mut buffer).await?;
    if line == b"EN" {
        return Ok(None);
    }
    let (mut info, mut flags) = metadata(line.strip_prefix(b"HD").ok_or_else(value_refused)?);
    if info.size.ok_or_else(value_refused)? > limit as u64 {
        return Ok(Some(Item { metadata: info, flags, bytes: None, cas: None }));
    }

    for _ in 0..3 {
        let before = if exact { server_time(&mut reader, &mut buffer).await? } else { None };
        reader.get_mut().write_all(&metaget(key, &encoded, b" v t f c")?).await.map_err(|_| servers::dropped())?;
        let line = read_line(&mut reader, &mut buffer).await?;
        if line == b"EN" {
            return Ok(None);
        }
        let tokens = line.strip_prefix(b"VA ").ok_or_else(value_refused)?;
        let space = tokens.iter().position(|byte| *byte == b' ').unwrap_or(tokens.len());
        let size: usize = number(&tokens[..space]).ok_or_else(value_refused)?;
        let tokens = &tokens[space..];
        let cas = token::<u64>(tokens, b'c').filter(|cas| *cas != 0);
        let remaining = token::<u64>(tokens, b't');
        (info, flags) = metadata(tokens);
        info.size = Some(size as u64);
        if size > limit {
            return Ok(Some(Item { metadata: info, flags, bytes: None, cas: None }));
        }
        let mut bytes = vec![0; size];
        reader.read_exact(&mut bytes).await.map_err(|_| servers::dropped())?;
        let mut end = [0; 2];
        reader.read_exact(&mut end).await.map_err(|_| servers::dropped())?;
        if end != *b"\r\n" {
            return Err(value_refused());
        }
        if let (Some(before), Some(seconds)) = (before, remaining) {
            let after = server_time(&mut reader, &mut buffer).await?;
            if after == Some(before) {
                info.ttl = Ttl::ExpiresAt(before.saturating_add(seconds).saturating_mul(1000));
            } else if after.is_some() {
                continue;
            }
        }
        return Ok(Some(Item { metadata: info, flags, bytes: Some(bytes), cas }));
    }
    Err(crate::error::AppError::new(
        Category::ListingRefused,
        "Memcached expiry could not be read at a stable server time. Reload the item.",
    ))
}

fn token<T: std::str::FromStr>(tokens: &[u8], name: u8) -> Option<T> {
    tokens.split(|byte| *byte == b' ').find_map(|token| {
        let (first, rest) = token.split_first()?;
        (*first == name).then(|| number(rest)).flatten()
    })
}

async fn server_time(reader: &mut BufReader<TcpStream>, buffer: &mut Vec<u8>) -> Result<Option<u64>> {
    reader.get_mut().write_all(b"stats\r\n").await.map_err(|_| servers::dropped())?;
    let mut time = None;
    for _ in 0..2048 {
        let line = read_line(reader, buffer).await?;
        if line == b"END" {
            return Ok(time);
        }
        if !line.starts_with(b"STAT ") {
            return Ok(None);
        }
        if let Some(value) = line.strip_prefix(b"STAT time ") {
            time = number(value);
        }
    }
    Err(value_refused())
}

pub(super) async fn write(address: &str, key: &[u8], old: Option<Item>, input: &Input) -> Result<()> {
    if input.kind != Kind::Item || !(1..=250).contains(&key.len()) {
        return Err(write::invalid());
    }
    if input.action == Action::Create {
        use base64::{Engine, engine::general_purpose::STANDARD};
        metaget(key, &STANDARD.encode(key), b"")?;
    }
    let binary = binary_write_socket(address).await?;
    let (cas, flags, expiry, body) = match (old.as_ref(), input.action) {
        (None, Action::Create) => {
            (0, 0, new_expiry(address, input.ttl.as_deref()).await?, input.value()?.bytes(super::values::SINGLE_LIMIT)?)
        }
        (Some(old), action @ (Action::Save | Action::Ttl | Action::Delete)) => {
            let cas = old.cas.ok_or_else(write::conflict)?;
            let previous = old.bytes.as_deref().ok_or_else(write::invalid)?;
            let body = match action {
                Action::Save => input.value()?.for_old(previous, super::values::SINGLE_LIMIT)?,
                Action::Ttl => previous.to_vec(),
                _ => Vec::new(),
            };
            let expiry = match action {
                Action::Ttl => new_expiry(address, input.ttl.as_deref()).await?,
                Action::Save => match &old.metadata.ttl {
                    Ttl::Persistent => 0,
                    Ttl::ExpiresAt(at) => u32::try_from(*at / 1000).map_err(|_| write::invalid())?,
                    _ => {
                        return Err(AppError::validation(
                            "Memcached did not supply an exact expiry to preserve. Reload the item.",
                        ));
                    }
                },
                _ => 0,
            };
            // Ordinary touch does not increment CAS. Detect it as close to the
            // conditional write as the protocol allows.
            let current = read_value(address, key, previous.len(), true).await?.ok_or_else(write::conflict)?;
            if current.cas != Some(cas)
                || current.bytes.as_deref() != Some(previous)
                || current.flags != old.flags
                || current.metadata.ttl != old.metadata.ttl
            {
                return Err(write::conflict());
            }
            (cas, old.flags, expiry, body)
        }
        _ => return Err(write::invalid()),
    };
    let Some(mut socket) = binary else {
        return text_write(address, key, input.action, cas, flags, expiry, &body).await;
    };
    let flags = if input.action == Action::Delete {
        0
    } else if let Ok(flags) = u32::try_from(flags) {
        flags
    } else {
        // Builds using LARGE_CLIENT_FLAGS retain more bits than the binary
        // protocol can send. Classic CAS can preserve them on text-safe names.
        return text_write(address, key, input.action, cas, flags, expiry, &body).await;
    };
    // Binary REPLACE with CAS leaves the current item intact even when allocating
    // the new item fails. Meta SET unlinks it on this error path.
    let opcode = match input.action {
        Action::Create => 0x02,
        Action::Delete => 0x04,
        _ => 0x03,
    };
    let extras = if opcode == 0x04 { 0 } else { 8 };
    let mut request = Vec::with_capacity(24 + extras + key.len() + body.len());
    request.extend([0x80, opcode]);
    request.extend((key.len() as u16).to_be_bytes());
    request.extend([extras as u8, 0, 0, 0]);
    request.extend(((extras + key.len() + body.len()) as u32).to_be_bytes());
    request.extend([0; 4]);
    request.extend(cas.to_be_bytes());
    if extras != 0 {
        request.extend(flags.to_be_bytes());
        request.extend(expiry.to_be_bytes());
    }
    request.extend(key);
    request.extend(body);
    socket.write_all(&request).await.map_err(|_| write::unknown())?;
    let mut header = [0; 24];
    socket.read_exact(&mut header).await.map_err(|_| write::unknown())?;
    if header[0] != 0x81 || header[1] != opcode {
        return Err(write::unknown());
    }
    match u16::from_be_bytes([header[6], header[7]]) {
        0 => Ok(()),
        1 | 2 | 5 => Err(write::conflict()),
        3 => Err(write::too_large()),
        0x20 | 0x24 => Err(AppError::new(Category::PermissionDenied, "Memcached denied permission for this write.")),
        0x82 => Err(write::full()),
        _ => Err(AppError::new(Category::ListingRefused, "Memcached refused the binary CAS write.")),
    }
}

// Probe the same socket that would carry the mutation. An ASCII-only server
// may close the connection on the first binary byte. No mutation has been sent.
async fn binary_write_socket(address: &str) -> Result<Option<TcpStream>> {
    let mut socket = connect(address).await?;
    let mut version = [0; 24];
    version[..2].copy_from_slice(&[0x80, 0x0b]);
    let binary = async {
        socket.write_all(&version).await?;
        let mut header = [0; 24];
        socket.read_exact(&mut header).await?;
        let size = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
        if header[..2] != [0x81, 0x0b] || header[6..8] != [0, 0] || !(1..=128).contains(&size) {
            return Ok::<_, std::io::Error>(false);
        }
        let mut body = [0; 128];
        socket.read_exact(&mut body[..size]).await?;
        Ok(true)
    };
    if matches!(tokio::time::timeout(servers::PROBE_TIMEOUT, binary).await, Ok(Ok(true))) {
        return Ok(Some(socket));
    }
    let ascii = async {
        let mut reader = BufReader::new(connect(address).await?);
        reader.get_mut().write_all(b"version\r\n").await.map_err(|_| servers::dropped())?;
        if !read_line(&mut reader, &mut Vec::new()).await?.starts_with(b"VERSION ") {
            return Err(value_refused());
        }
        Ok(None)
    };
    tokio::time::timeout(servers::CONNECT_TIMEOUT, ascii).await.unwrap_or_else(|_| Err(servers::timeout()))
}

async fn text_write(
    address: &str,
    key: &[u8],
    action: Action,
    cas: u64,
    flags: u64,
    expiry: u32,
    body: &[u8],
) -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let request = if action == Action::Delete {
        let mut request = b"md ".to_vec();
        if binary_key(key) {
            request.extend_from_slice(STANDARD.encode(key).as_bytes());
            request.extend_from_slice(b" b");
        } else {
            request.extend_from_slice(key);
        }
        request.extend_from_slice(format!(" C{cas}\r\n").as_bytes());
        request
    } else {
        // Classic add/CAS do not remove the item on an allocation failure.
        // Meta set can remove it, so binary names cannot use this fallback.
        if binary_key(key) {
            return Err(AppError::validation(
                "Memcached needs binary protocol support and 32-bit flags to store this binary key safely.",
            ));
        }
        let mut request = if action == Action::Create { b"add ".to_vec() } else { b"cas ".to_vec() };
        request.extend_from_slice(key);
        request.extend_from_slice(format!(" {flags} {expiry} {}", body.len()).as_bytes());
        if action != Action::Create {
            request.extend_from_slice(format!(" {cas}").as_bytes());
        }
        request.extend_from_slice(b"\r\n");
        request.extend_from_slice(body);
        request.extend_from_slice(b"\r\n");
        request
    };
    let mut reader = BufReader::new(connect(address).await?);
    reader.get_mut().write_all(&request).await.map_err(|_| write::unknown())?;
    match read_line(&mut reader, &mut Vec::new()).await.map_err(|_| write::unknown())? {
        b"STORED" if action != Action::Delete => Ok(()),
        b"HD" if action == Action::Delete => Ok(()),
        b"EXISTS" | b"NOT_FOUND" | b"NOT_STORED" | b"EX" | b"NF" => Err(write::conflict()),
        line if line.starts_with(b"SERVER_ERROR object too large") => Err(write::too_large()),
        line if line.starts_with(b"SERVER_ERROR out of memory") => Err(write::full()),
        _ => Err(AppError::new(Category::ListingRefused, "Memcached refused the conditional text write.")),
    }
}

async fn new_expiry(address: &str, input: Option<&str>) -> Result<u32> {
    match write::expiry(Some(input.unwrap_or("persist")), true)? {
        Expiry::Remove => Ok(0),
        Expiry::After(seconds @ 1..=2_592_000) => Ok(seconds as u32),
        Expiry::After(seconds) => {
            let mut reader = BufReader::new(connect(address).await?);
            let now = server_time(&mut reader, &mut Vec::new()).await?.ok_or_else(value_refused)?;
            u32::try_from(now.saturating_add(seconds))
                .map_err(|_| AppError::validation("This duration exceeds Memcached's 32-bit absolute expiry range."))
        }
    }
}

fn value_refused() -> AppError {
    AppError::new(Category::ListingRefused, "Memcached did not allow the item read or returned an invalid reply.")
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
