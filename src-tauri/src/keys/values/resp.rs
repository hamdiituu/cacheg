//! The value reader needs to reject oversized RESP bodies before allocating them.
use std::io::{self, BufRead, Read, Write};
use std::sync::{Arc, Mutex, Weak};

use rustls::pki_types::{CertificateDer, pem::PemObject};
use sha2::{Digest, Sha256};
use ureq::config::Config;
use ureq::tls::{Certificate, RootCerts, TlsConfig};
use ureq::unversioned::{
    resolver::{DefaultResolver, Resolver},
    transport::{
        ConnectionDetails, Connector, NextTimeout, RustlsConnector, ShutdownHandle, TcpConnector, Transport,
        TransportAdapter, time::Instant,
    },
};

use super::{ROW_LIMIT, SINGLE_LIMIT, invalid};
use crate::error::{AppError, Category};
use crate::{servers, storage::ConnectionFields};

const REPLY_LIMIT: usize = 8 * 1024 * 1024;
const MAX_DISCARDED: usize = 512 * 1024 * 1024;
const MAX_NODES: usize = 32_768;
const MAX_HEADER: usize = 1024;

pub(super) enum Reply {
    Nil,
    Error(ServerCode),
    Int(i64),
    Bytes(Vec<u8>),
    Array(Vec<Reply>),
    Omitted { size: usize, digest: [u8; 32] },
}

impl Reply {
    pub(super) fn array(self) -> Result<Vec<Self>> {
        match self {
            Self::Array(items) => Ok(items),
            _ => Err(Failure::Invalid),
        }
    }

    pub(super) fn nonnegative(self) -> Result<u64> {
        match self {
            Self::Int(value) => u64::try_from(value).map_err(|_| Failure::Invalid),
            _ => Err(Failure::Invalid),
        }
    }

    pub(super) fn bytes(self) -> Result<Vec<u8>> {
        match self {
            Self::Bytes(bytes) => Ok(bytes),
            _ => Err(Failure::Invalid),
        }
    }
}

pub(super) enum Failure {
    Io(io::Error),
    Server(ServerCode),
    Invalid,
    Limit,
}

#[derive(Clone, Copy)]
pub(super) enum ServerCode {
    WrongType,
    Permission,
    NoAuth,
    Full,
    TooLarge,
    UnknownCommand,
    Other,
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<Failure> for AppError {
    fn from(error: Failure) -> Self {
        match error {
            Failure::Io(error) if matches!(error.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) => {
                servers::timeout()
            }
            Failure::Io(_) => servers::dropped(),
            Failure::Server(ServerCode::Permission) => AppError::new(
                Category::PermissionDenied,
                "Redis or Valkey denied permission for this value read (NOPERM).",
            ),
            Failure::Server(ServerCode::NoAuth) => {
                AppError::new(Category::Authentication, "Authentication is required for this value read.")
            }
            Failure::Server(_) => AppError::new(Category::ListingRefused, "Redis or Valkey refused the value read."),
            Failure::Invalid => invalid(),
            Failure::Limit => {
                AppError::new(Category::ListingRefused, "The Redis or Valkey reply exceeded the read limit.")
            }
        }
    }
}

pub(super) type Result<T> = std::result::Result<T, Failure>;

#[derive(Default)]
struct SocketState {
    closed: bool,
    socket: Option<Weak<dyn ShutdownHandle>>,
}

/// Cancelling an async page shuts down the underlying blocking TLS/TCP exchange.
#[derive(Default)]
pub(crate) struct CancelSocket(Arc<Mutex<SocketState>>);

impl Drop for CancelSocket {
    fn drop(&mut self) {
        self.close();
    }
}

impl CancelSocket {
    pub(crate) fn is_closed(&self) -> bool {
        self.0.lock().unwrap().closed
    }

    pub(crate) fn close(&self) {
        let mut state = self.0.lock().unwrap();
        state.closed = true;
        if let Some(socket) = state.socket.take().and_then(|socket| socket.upgrade()) {
            socket.shutdown();
        }
    }
}

pub(crate) struct TransportFactory {
    state: Arc<Mutex<SocketState>>,
}

impl CancelSocket {
    pub(crate) fn factory(&self) -> TransportFactory {
        TransportFactory { state: self.0.clone() }
    }
}

pub(crate) struct Connection(io::BufReader<TransportAdapter>);

impl TransportFactory {
    pub(crate) fn connect(
        &self,
        fields: &ConnectionFields,
        password: Option<&str>,
    ) -> crate::error::Result<Connection> {
        let mut connection =
            self.open(&fields.address(), fields.tls, fields.tls_insecure, fields.ca_file.as_deref())?;
        match connection.query(&redis::cmd("PING"), MAX_HEADER) {
            Ok(Reply::Bytes(reply)) if reply == b"PONG" => {}
            Err(Failure::Server(ServerCode::NoAuth | ServerCode::Permission)) => {}
            Err(error) => return Err(error.into()),
            _ => return Err(invalid()),
        }
        if let Some(password) = password {
            let mut command = redis::cmd("AUTH");
            if !fields.username.is_empty() {
                command.arg(&fields.username);
            }
            match connection.query(command.arg(password), MAX_HEADER) {
                Ok(Reply::Bytes(reply)) if reply == b"OK" => {}
                Err(error @ Failure::Io(_)) => return Err(error.into()),
                _ => return Err(AppError::new(Category::Authentication, "Authentication failed.")),
            }
        }
        if fields.database != 0 {
            connection.query(redis::cmd("SELECT").arg(fields.database), MAX_HEADER)?;
        }
        // Older servers or restricted ACLs may refuse this per-connection option.
        match connection.query(redis::cmd("CLIENT").arg("NO-TOUCH").arg("ON"), MAX_HEADER) {
            Ok(_) | Err(Failure::Server(_)) => {}
            Err(error) => return Err(error.into()),
        }
        Ok(connection)
    }
    pub(crate) fn open(
        &self,
        address: &str,
        tls_enabled: bool,
        insecure: bool,
        ca_file: Option<&str>,
    ) -> crate::error::Result<Connection> {
        let deadline = NextTimeout { after: servers::CONNECT_TIMEOUT.into(), ..NextTimeout::default() };
        let uri = format!("{}://{}", if tls_enabled { "https" } else { "http" }, address)
            .parse()
            .map_err(|_| AppError::validation("Invalid Redis or Valkey address."))?;
        let tls = TlsConfig::builder().disable_verification(insecure);
        let tls = if let Some(path) = ca_file {
            let bytes = std::fs::File::open(path).map_err(|_| ca_error())?;
            let mut pem = Vec::new();
            bytes.take(1024 * 1024 + 1).read_to_end(&mut pem).map_err(|_| ca_error())?;
            if pem.len() > 1024 * 1024 {
                return Err(ca_error());
            }
            let certificates = CertificateDer::pem_slice_iter(&pem)
                .map(|cert| cert.map(|cert| Certificate::from_der(&cert).to_owned()))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|_| ca_error())?;
            if certificates.is_empty() {
                return Err(ca_error());
            }
            tls.root_certs(RootCerts::Specific(certificates.into()))
        } else {
            tls.root_certs(RootCerts::WebPki)
        };
        let config = Config::builder().tls_config(tls.build()).no_delay(true).build();
        let resolver = DefaultResolver::default();
        let now = Instant::now();
        let addresses = resolver.resolve(&uri, &config, deadline).map_err(connection_error)?;
        let state = self.state.clone();
        let details = ConnectionDetails {
            uri: &uri,
            addrs: addresses,
            config: &config,
            request_level: false,
            resolver: &resolver,
            now,
            timeout: deadline,
            current_time: Arc::new(Instant::now),
            run_connector: Arc::new(|_| Err(ureq::Error::ConnectionFailed)),
            register_shutdown: Arc::new(move |socket| {
                let mut state = state.lock().unwrap();
                if state.closed {
                    if let Some(socket) = socket.upgrade() {
                        socket.shutdown();
                    }
                    return Err(ureq::Error::ConnectionFailed);
                }
                state.socket = Some(socket);
                Ok(())
            }),
        };
        let connector = Connector::<()>::chain(TcpConnector::default(), RustlsConnector::default());
        let transport = connector.connect(&details, None).map_err(connection_error)?.ok_or_else(servers::dropped)?;
        Ok(Connection(io::BufReader::new(TransportAdapter::new(transport.boxed(), details.current_time))))
    }
}

fn ca_error() -> AppError {
    AppError::new(Category::Tls, "Could not load the TLS CA file. Select a readable PEM certificate.")
}

fn connection_error(error: ureq::Error) -> AppError {
    match error {
        ureq::Error::Timeout(_) => servers::timeout(),
        ureq::Error::Tls(_) | ureq::Error::Rustls(_) | ureq::Error::Pem(_) => {
            AppError::new(Category::Tls, "TLS verification failed.")
        }
        _ => servers::dropped(),
    }
}

impl Connection {
    pub(crate) fn exchange<T>(
        &mut self,
        request: &[u8],
        deadline: std::time::Duration,
        read: impl FnOnce(&mut dyn BufRead) -> T,
    ) -> io::Result<T> {
        self.0.get_mut().set_timeout(NextTimeout { after: deadline.into(), ..NextTimeout::default() });
        self.0.get_mut().write_all(request)?;
        self.0.get_mut().flush()?;
        Ok(read(&mut self.0))
    }

    pub(super) fn query(&mut self, command: &redis::Cmd, bulk_limit: usize) -> Result<Reply> {
        self.request(command, bulk_limit, REPLY_LIMIT, MAX_DISCARDED, MAX_NODES)
    }

    pub(super) fn preview(&mut self, command: &redis::Cmd, bulk_limit: usize) -> Result<Reply> {
        self.request(command, bulk_limit, 16 * 1024, 0, 2048)
    }

    fn request(
        &mut self,
        command: &redis::Cmd,
        bulk_limit: usize,
        budget: usize,
        discard: usize,
        nodes: usize,
    ) -> Result<Reply> {
        self.0.get_mut().set_timeout(NextTimeout { after: servers::CONNECT_TIMEOUT.into(), ..NextTimeout::default() });
        self.0.get_mut().write_all(&command.get_packed_command())?;
        self.0.get_mut().flush()?;
        let mut parser = Parser { input: &mut self.0, budget, discard, nodes, bulk_limit };
        parser.read(0)
    }
}

struct Parser<'a, R> {
    input: &'a mut R,
    budget: usize,
    discard: usize,
    nodes: usize,
    bulk_limit: usize,
}

impl<R: BufRead> Parser<'_, R> {
    fn charge(&mut self, amount: usize) -> Result<()> {
        self.budget = self.budget.checked_sub(amount).ok_or(Failure::Limit)?;
        Ok(())
    }

    fn read(&mut self, depth: usize) -> Result<Reply> {
        if depth > 5 || self.nodes == 0 {
            return Err(Failure::Limit);
        }
        self.nodes -= 1;
        let mut header = Vec::new();
        let length = self.input.take(MAX_HEADER as u64 + 1).read_until(b'\n', &mut header)?;
        if length == 0 {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        if length > MAX_HEADER {
            return Err(Failure::Limit);
        }
        self.charge(length)?;
        let (kind, body) = header.strip_suffix(b"\r\n").and_then(|line| line.split_first()).ok_or(Failure::Invalid)?;
        match kind {
            b'+' => Ok(Reply::Bytes(body.to_vec())),
            b'-' => {
                let code = match body.split(|&byte| byte == b' ').next() {
                    Some(b"NOPERM") => ServerCode::Permission,
                    _ if body.starts_with(b"ERR ACL failure")
                        || body.starts_with(b"ERR user does not have permissions") =>
                    {
                        ServerCode::Permission
                    }
                    Some(b"WRONGTYPE") => ServerCode::WrongType,
                    Some(b"NOAUTH") => ServerCode::NoAuth,
                    Some(b"OOM") => ServerCode::Full,
                    _ if body.starts_with(b"ERR unknown command") => ServerCode::UnknownCommand,
                    _ if body.starts_with(b"ERR string exceeds maximum") => ServerCode::TooLarge,
                    _ => ServerCode::Other,
                };
                if depth == 0 { Err(Failure::Server(code)) } else { Ok(Reply::Error(code)) }
            }
            b':' => Ok(Reply::Int(parse_number(body)?)),
            b'$' | b'*' if body == b"-1" => Ok(Reply::Nil),
            b'$' => self.bulk(parse_number(body)?),
            b'*' => {
                let count: usize = parse_number(body)?;
                if count > self.nodes {
                    return Err(Failure::Limit);
                }
                let mut items = Vec::with_capacity(count.min(1024));
                for _ in 0..count {
                    items.push(self.read(depth + 1)?);
                }
                Ok(Reply::Array(items))
            }
            _ => Err(Failure::Invalid),
        }
    }

    fn bulk(&mut self, size: usize) -> Result<Reply> {
        self.charge(2)?;
        let reply = if size <= self.bulk_limit {
            self.charge(size)?;
            let mut bytes = vec![0; size];
            self.input.read_exact(&mut bytes)?;
            Reply::Bytes(bytes)
        } else {
            self.discard = self.discard.checked_sub(size).ok_or(Failure::Limit)?;
            let mut remaining = size;
            let mut digest = Sha256::new();
            while remaining != 0 {
                let buffer = self.input.fill_buf()?;
                let available = buffer.len().min(remaining);
                if available == 0 {
                    return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
                }
                digest.update(&buffer[..available]);
                self.input.consume(available);
                remaining -= available;
            }
            Reply::Omitted { size, digest: digest.finalize().into() }
        };
        let mut suffix = [0; 2];
        self.input.read_exact(&mut suffix)?;
        if suffix != *b"\r\n" {
            return Err(Failure::Invalid);
        }
        Ok(reply)
    }
}

fn parse_number<T: std::str::FromStr>(bytes: &[u8]) -> Result<T> {
    std::str::from_utf8(bytes).ok().and_then(|text| text.parse().ok()).ok_or(Failure::Invalid)
}

pub(super) const COLLECTION_BULK: usize = ROW_LIMIT;
pub(super) const STRING_BULK: usize = SINGLE_LIMIT;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_resp_preserves_bytes_and_skips_oversized_cells() {
        let data = b"*3\r\n$3\r\n\x00\xffx\r\n$5\r\n12345\r\n$1\r\nz\r\n";
        let huge = b"$104857600\r\n";
        let mut input = huge.as_slice();
        let mut data = data.as_slice();
        let mut parser = Parser { input: &mut data, budget: 100, discard: 100, nodes: 10, bulk_limit: 4 };
        let Ok(Reply::Array(replies)) = parser.read(0) else {
            panic!("expected array");
        };
        assert!(
            matches!(&replies[..], [Reply::Bytes(a), Reply::Omitted { size: 5, .. }, Reply::Bytes(b)] if a == b"\x00\xffx" && b == b"z")
        );
        parser.input = &mut input;
        assert!(matches!(parser.read(0), Err(Failure::Limit)));
    }
}
