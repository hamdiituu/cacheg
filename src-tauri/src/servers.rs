//! Protocol handshakes and health probes. Raw driver errors and server replies stay here.
use std::collections::HashMap;
use std::time::{Duration, Instant};

use redis::{
    AsyncConnectionConfig, ConnectionAddr, ErrorKind, IntoConnectionInfo, RedisConnectionInfo, TlsCertificates,
};
use serde::Serialize;

use crate::error::{AppError, Category, Result};
use crate::hazelcast;
use crate::storage::{ConnectionFields, ServerType};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerDetails {
    pub server_type: ServerType,
    pub version: Option<String>,
    pub address: String,
    pub mode: Option<&'static str>,
    /// Whether the server offers the JSON document type.
    pub json: bool,
    pub duration_ms: u64,
}

pub enum Client {
    Redis(redis::aio::MultiplexedConnection),
    Memcached(Box<async_memcached::Client>),
    Hazelcast(Box<hazelcast::Client>),
}

pub async fn open(fields: &ConnectionFields, password: Option<String>) -> Result<(Client, ServerDetails)> {
    let started = Instant::now();
    let mut details = ServerDetails {
        server_type: fields.server_type,
        address: fields.address(),
        version: None,
        mode: None,
        json: false,
        duration_ms: 0,
    };
    let client = match fields.server_type {
        ServerType::Redis | ServerType::Valkey => {
            Client::Redis(open_redis(fields, password.as_deref(), &mut details).await?)
        }
        ServerType::Memcached => {
            use async_memcached::Error;
            let mut client = async_memcached::Client::new(format!("tcp://{}", details.address)).await.map_err(
                |error| match error {
                    Error::Connect(_) => unreachable(),
                    _ => wrong_kind(),
                },
            )?;
            let reply = client.version().await.map_err(|_| wrong_kind())?;
            details.version = safe_version(&reply, None);
            if details.version.is_none() {
                return Err(wrong_kind());
            }
            Client::Memcached(Box::new(client))
        }
        ServerType::Hazelcast => {
            let client =
                hazelcast::Client::connect(&details.address, &fields.cluster_name).await.map_err(
                    |error| match error {
                        hazelcast::Error::WrongClusterName => {
                            AppError::new(Category::WrongClusterName, "The Hazelcast member rejected the cluster name.")
                        }
                        hazelcast::Error::Authentication(_) => auth_error(),
                        hazelcast::Error::Timeout(_) => timeout(),
                        hazelcast::Error::Connect(_) => unreachable(),
                        _ => wrong_kind(),
                    },
                )?;
            details.version = safe_version(client.server_version(), None);
            Client::Hazelcast(Box::new(client))
        }
    };
    details.duration_ms = elapsed_ms(started);
    Ok((client, details))
}

impl Client {
    pub async fn probe(&mut self) -> Result<()> {
        let healthy = match self {
            Self::Redis(client) => redis::cmd("PING")
                .query_async::<String>(client)
                .await
                .map_or_else(|error| error.code() == Some("NOPERM"), |reply| reply == "PONG"),
            Self::Memcached(client) => client.version().await.is_ok(),
            Self::Hazelcast(client) => client.probe().await.is_ok(),
        };
        if healthy { Ok(()) } else { Err(dropped()) }
    }

    pub async fn recover(&mut self, details: &mut ServerDetails) -> Result<()> {
        let Self::Hazelcast(client) = self else { return Err(dropped()) };
        let started = Instant::now();
        client.reconnect().await.map_err(|_| dropped())?;
        details.address = client.active_address().into();
        details.version = safe_version(client.server_version(), None);
        details.duration_ms = elapsed_ms(started);
        Ok(())
    }
}

async fn open_redis(
    fields: &ConnectionFields,
    password: Option<&str>,
    details: &mut ServerDetails,
) -> Result<redis::aio::MultiplexedConnection> {
    let mut connection = redis_connection(fields, password).await?;
    let hello = redis::cmd("HELLO").query_async::<HashMap<String, redis::Value>>(&mut connection).await;
    if let Ok(hello) = &hello {
        let get = |key| hello.get(key).and_then(|value| redis::from_redis_value::<String>(value.clone()).ok());
        details.server_type = match get("server").as_deref() {
            Some("valkey") => ServerType::Valkey,
            Some("redis") => ServerType::Redis,
            _ => fields.server_type,
        };
        details.version = get("version").as_deref().and_then(|version| safe_version(version, password));
        details.mode = mode(get("mode").as_deref());
    }
    // INFO can identify Valkey in Redis compatibility mode and older Redis versions.
    let info = redis::cmd("INFO").arg("server").query_async::<String>(&mut connection).await;
    if let Ok(info) = &info {
        let get = |key| {
            info.lines()
                .filter_map(|line| line.split_once(':'))
                .find_map(|(name, value)| (name == key).then_some(value))
        };
        if let Some(version) = get("valkey_version") {
            details.server_type = ServerType::Valkey;
            details.version = safe_version(version, password);
        } else if let Some(version) = get("redis_version")
            && details.server_type != ServerType::Valkey
        {
            details.server_type = ServerType::Redis;
            details.version = safe_version(version, password);
        }
        details.mode = mode(get("redis_mode")).or(details.mode);
    }
    // ACLs can deny both metadata commands. A transport failure during either still fails the handshake.
    let json =
        redis::cmd("COMMAND").arg("INFO").arg("JSON.SET").query_async::<Vec<redis::Value>>(&mut connection).await;
    details.json = matches!(json.as_deref(), Ok([command]) if *command != redis::Value::Nil);
    for result in [hello.err(), info.err(), json.err()].into_iter().flatten() {
        if result.is_io_error() || result.is_timeout() {
            return Err(redis_request_error(&result));
        }
    }
    Ok(connection)
}

/// Open and authenticate a dedicated connection, without requesting server metadata.
pub(crate) async fn redis_connection(
    fields: &ConnectionFields,
    password: Option<&str>,
) -> Result<redis::aio::MultiplexedConnection> {
    let address = if fields.tls {
        // Another TLS client may have selected the process provider already.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        ConnectionAddr::TcpTls {
            host: fields.hostname().into(),
            port: fields.port,
            insecure: fields.tls_insecure,
            tls_params: None,
        }
    } else {
        ConnectionAddr::Tcp(fields.hostname().into(), fields.port)
    };
    let info = address
        .into_connection_info()
        .map_err(|_| wrong_kind())?
        .set_redis_settings(RedisConnectionInfo::default().set_skip_set_lib_name());
    let client = if let Some(path) = &fields.ca_file {
        use tokio::io::AsyncReadExt;
        let mut bytes = Vec::new();
        tokio::fs::File::open(path)
            .await
            .map_err(|_| ca_error())?
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| ca_error())?;
        if bytes.is_empty() || bytes.len() > 1024 * 1024 {
            return Err(ca_error());
        }
        redis::Client::build_with_tls(info, TlsCertificates { client_tls: None, root_cert: Some(bytes) })
    } else {
        redis::Client::open(info)
    }
    .map_err(|_| if fields.tls { ca_error() } else { wrong_kind() })?;
    let config = AsyncConnectionConfig::new().set_connection_timeout(None).set_response_timeout(None);
    let mut connection = client
        .get_multiplexed_async_connection_with_config(&config)
        .await
        .map_err(|error| redis_open_error(&error, fields.tls))?;

    // Confirm RESP before sending a password. This also keeps credentials out of driver configuration.
    match redis::cmd("PING").query_async::<String>(&mut connection).await {
        Ok(reply) if reply == "PONG" => {}
        Err(error) if error.code() == Some("NOAUTH") && password.is_some() => {}
        Err(error) if error.code() == Some("NOPERM") => {}
        Err(error) if error.is_connection_dropped() => return Err(wrong_kind()),
        Err(error) => return Err(redis_request_error(&error)),
        Ok(_) => return Err(wrong_kind()),
    }
    if let Some(password) = password {
        let mut auth = redis::cmd("AUTH");
        if !fields.username.is_empty() {
            auth.arg(&fields.username);
        }
        let reply = auth.arg(password).query_async::<String>(&mut connection).await.map_err(|error| {
            if error.is_io_error() || error.is_timeout() { redis_request_error(&error) } else { auth_error() }
        })?;
        if reply != "OK" {
            return Err(auth_error());
        }
    } else if !fields.username.is_empty() {
        return Err(AppError::new(Category::Authentication, "A password is required for this Redis or Valkey user."));
    }
    if fields.database != 0 {
        select_database(&mut connection, fields.database).await?;
    }

    Ok(connection)
}

pub(crate) async fn select_database(connection: &mut redis::aio::MultiplexedConnection, database: i32) -> Result<()> {
    redis::cmd("SELECT").arg(database).exec_async(connection).await.map_err(|error| {
        if error.detail().is_some_and(|detail| detail.contains("DB index") || detail.contains("SELECT is not allowed"))
        {
            AppError::validation("The selected database number is unavailable on this server.")
        } else {
            redis_request_error(&error)
        }
    })
}

pub(crate) fn mode(mode: Option<&str>) -> Option<&'static str> {
    match mode {
        Some("standalone") => Some("standalone"),
        Some("cluster") => Some("cluster"),
        Some("sentinel") => Some("sentinel"),
        _ => None,
    }
}

pub(crate) fn safe_version(value: &str, secret: Option<&str>) -> Option<String> {
    let value = value.trim();
    let valid = value.len() <= 48
        && value.as_bytes().first().is_some_and(u8::is_ascii_digit)
        && value.contains('.')
        && value.bytes().all(|ch| ch.is_ascii_alphanumeric() || b".+-_".contains(&ch))
        && !secret.is_some_and(|secret| value.contains(secret));
    valid.then(|| value.into())
}

fn redis_open_error(error: &redis::RedisError, tls: bool) -> AppError {
    use std::error::Error as StdError;
    use std::io;
    use std::sync::Arc;

    let source = error.source().map(|source| {
        // redis::RedisError stores transport errors behind an Arc.
        source.downcast_ref::<Arc<dyn StdError + Send + Sync>>().map_or(source, |inner| &**inner)
    });
    let tls_failure = source.is_some_and(|source| {
        source.is::<rustls::Error>()
            || source.is::<rustls::pki_types::InvalidDnsNameError>()
            || source
                .downcast_ref::<io::Error>()
                .is_some_and(|io| matches!(io.kind(), io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof))
    });
    if error.is_timeout() {
        timeout()
    } else if tls && (error.kind() == ErrorKind::InvalidClientConfig || tls_failure) {
        AppError::new(Category::Tls, "TLS handshake failed. Check the certificate, CA, and server name.")
    } else {
        unreachable()
    }
}

pub(crate) fn redis_request_error(error: &redis::RedisError) -> AppError {
    match error.code() {
        Some("NOAUTH" | "WRONGPASS") => auth_error(),
        Some("NOPERM") => AppError::new(Category::PermissionDenied, "Redis or Valkey denied permission (NOPERM)."),
        _ if error.is_timeout() => timeout(),
        _ if error.is_connection_dropped() => dropped(),
        _ => wrong_kind(),
    }
}

fn wrong_kind() -> AppError {
    AppError::new(Category::WrongServerKind, "The endpoint did not answer with the selected server protocol.")
}

fn auth_error() -> AppError {
    AppError::new(Category::Authentication, "Authentication failed. Check the username, password, and permissions.")
}

fn ca_error() -> AppError {
    AppError::new(Category::Tls, "Could not load the TLS CA file. Select a readable PEM certificate.")
}

fn unreachable() -> AppError {
    AppError::new(Category::Unreachable, "Could not reach the server. Check its address and port.")
}

pub fn timeout() -> AppError {
    AppError::new(Category::Timeout, "The server did not respond in time.")
}

pub fn cancelled() -> AppError {
    AppError::new(Category::Cancelled, "Connection attempt cancelled.")
}

pub fn dropped() -> AppError {
    AppError::new(Category::Disconnected, "The server connection was lost.")
}

pub fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}
