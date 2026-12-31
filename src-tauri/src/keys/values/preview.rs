//! Bounded row previews use their own transport and never establish write guards.
use std::future::Future;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

use super::super::{MAX_KEY_BYTES, Scope, hazelcast_error, memcached};
use super::{Cell, Single, decode_hazelcast, invalid, redis, resp};
use crate::error::{AppError, Category, Result};
use crate::hazelcast;
use crate::storage::ConnectionFields;

pub(crate) const BATCH: usize = 32;
const PREFIX: usize = 1024;
const ITEMS: usize = 4;
const JSON_DOCUMENT: u64 = 64 * 1024;

#[derive(Deserialize)]
pub(crate) struct Input {
    scope: Scope,
    names: Vec<String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum Preview {
    Single { value: Single },
    Collection { kind: &'static str, rows: Vec<Vec<Cell>> },
    Gone,
    Large,
    Unavailable,
}

pub(crate) async fn read(
    cache: &mut Option<super::super::ReadClient>,
    mut fields: ConnectionFields,
    address: String,
    input: Input,
    password: impl Future<Output = Result<Option<String>>>,
) -> Result<Vec<Preview>> {
    use super::super::ReadClient;

    input.scope.validate(&fields)?;
    if !(1..=BATCH).contains(&input.names.len())
        || input.names.iter().map(String::len).sum::<usize>() > super::super::MAX_ENCODED_NAMES
    {
        return Err(AppError::validation("The preview batch exceeds the key limit."));
    }
    let keys = input
        .names
        .iter()
        .map(|name| STANDARD.decode(name).map_err(|_| AppError::validation("Invalid key bytes.")))
        .collect::<Result<Vec<_>>>()?;
    if keys.iter().map(Vec::len).sum::<usize>() > MAX_KEY_BYTES {
        return Err(AppError::validation("The preview batch exceeds 16 MiB of name bytes."));
    }
    match input.scope {
        Scope::Redis { database } => {
            fields.database = database;
            let mut password = std::pin::pin!(password);
            // The password future is only polled on opening a transport.
            let mut secret = None;
            if cache.is_none() {
                secret = Some(password.as_mut().await?);
                let mut socket =
                    crate::servers::redis_connection(&fields, secret.as_ref().and_then(|s| s.as_deref())).await?;
                let _ = ::redis::cmd("CLIENT").arg("NO-TOUCH").arg("ON").query_async::<()>(&mut socket).await;
                *cache = Some(ReadClient::Redis(socket, database));
            }
            let Some(ReadClient::Redis(socket, selected)) = cache else { return Err(invalid()) };
            if *selected != database {
                crate::servers::select_database(socket, database).await?;
                *selected = database;
            }
            let (mut values, collections) = strings(socket, &keys).await?;
            if !collections.is_empty() {
                let secret = match secret {
                    Some(secret) => secret,
                    None => password.await?,
                };
                let cancel = resp::CancelSocket::default();
                let factory = cancel.factory();
                let previews = tokio::task::spawn_blocking(move || {
                    let mut connection = None;
                    collections
                        .into_iter()
                        .map(|(index, kind)| {
                            if connection.is_none() {
                                connection = Some(factory.connect(&fields, secret.as_deref())?);
                            }
                            let value = match collection(connection.as_mut().unwrap(), &keys[index], kind) {
                                Ok(value) => value,
                                Err(resp::Failure::Limit) => {
                                    connection = None;
                                    Preview::Large
                                }
                                Err(resp::Failure::Server(_)) => Preview::Unavailable,
                                Err(error) => return Err(error.into()),
                            };
                            Ok((index, value))
                        })
                        .collect::<Result<Vec<_>>>()
                })
                .await
                .map_err(|_| invalid())??;
                for (index, preview) in previews {
                    values[index] = preview;
                }
            }
            Ok(values)
        }
        Scope::Memcached => {
            let mut values = Vec::with_capacity(keys.len());
            for key in keys {
                values.push(match memcached::read_value(&address, &key, PREFIX, false).await {
                    Ok(None) => Preview::Gone,
                    Ok(Some(item)) => {
                        item.bytes.map_or(Preview::Large, |bytes| Preview::Single { value: Single::new(&bytes) })
                    }
                    Err(error) if error.category == Category::Validation => Preview::Unavailable,
                    Err(error) => return Err(error),
                });
            }
            Ok(values)
        }
        Scope::Hazelcast { map } => {
            let client = ReadClient::hazelcast(cache, &address, &fields.cluster_name).await?;
            let mut values = Vec::with_capacity(keys.len());
            for key in keys {
                let key = hazelcast::Data::from_bytes(key)
                    .map_err(|_| AppError::validation("Invalid Hazelcast key bytes."))?;
                let entry = client.entry_view_with_limit(&map, &key, PREFIX).await.map_err(hazelcast_error)?;
                values.push(match entry {
                    None => Preview::Gone,
                    Some(entry) => {
                        entry.value.map_or(Preview::Large, |value| Preview::Single { value: decode_hazelcast(&value) })
                    }
                });
            }
            Ok(values)
        }
    }
}

type Collections = Vec<(usize, &'static str)>;

async fn strings(
    socket: &mut ::redis::aio::MultiplexedConnection,
    keys: &[Vec<u8>],
) -> Result<(Vec<Preview>, Collections)> {
    let mut pipeline = ::redis::pipe();
    for key in keys {
        pipeline.cmd("TYPE").arg(key);
    }
    let kinds: Vec<String> = pipeline.query_async(socket).await.map_err(super::super::redis_error)?;
    let mut pipeline = ::redis::pipe();
    let mut strings = Vec::new();
    let mut collections = Vec::new();
    let mut previews = Vec::with_capacity(keys.len());
    for (index, (key, kind)) in keys.iter().zip(kinds).enumerate() {
        previews.push(match kind.as_str() {
            "none" => Preview::Gone,
            "string" => {
                pipeline.cmd("GETRANGE").arg(key).arg(0).arg(PREFIX);
                strings.push(index);
                Preview::Unavailable
            }
            kind => {
                let kind = match kind {
                    "hash" => Some("hash"),
                    "list" => Some("list"),
                    "zset" => Some("zset"),
                    "set" => Some("set"),
                    "stream" => Some("stream"),
                    redis::JSON => Some(redis::JSON),
                    _ => None,
                };
                if let Some(kind) = kind {
                    collections.push((index, kind));
                }
                Preview::Unavailable
            }
        });
    }
    if previews.len() != keys.len() {
        return Err(invalid());
    }
    if !strings.is_empty() {
        let values: Vec<::redis::RedisResult<Vec<u8>>> =
            pipeline.ignore_errors().query_async(socket).await.map_err(super::super::redis_error)?;
        if values.len() != strings.len() {
            return Err(invalid());
        }
        for (index, result) in strings.into_iter().zip(values) {
            if let Ok(bytes) = result {
                let truncated = bytes.len() > PREFIX;
                let mut value = Single::new(&bytes[..bytes.len().min(PREFIX)]);
                value.truncated = truncated;
                previews[index] = Preview::Single { value };
            }
        }
    }
    Ok((previews, collections))
}

fn collection(socket: &mut resp::Connection, key: &[u8], kind: &'static str) -> resp::Result<Preview> {
    use resp::{Failure, Reply};

    if kind == redis::JSON {
        // The server serializes the whole document, so ask only for small ones.
        match socket.query(::redis::cmd("MEMORY").arg("USAGE").arg(key), 64)? {
            Reply::Nil => return Ok(Preview::Gone),
            size => {
                if size.nonnegative()? > JSON_DOCUMENT {
                    return Ok(Preview::Large);
                }
            }
        }
        return Ok(match socket.query(::redis::cmd("JSON.GET").arg(key), JSON_DOCUMENT as usize)? {
            Reply::Bytes(bytes) => {
                let mut value = Single::new(&bytes[..bytes.len().min(PREFIX)]);
                value.truncated = bytes.len() > PREFIX;
                Preview::Single { value }
            }
            Reply::Nil => Preview::Gone,
            _ => Preview::Large,
        });
    }

    let command = match kind {
        "hash" | "set" => ::redis::cmd(if kind == "hash" { "HSCAN" } else { "SSCAN" })
            .arg(key)
            .arg(0)
            .arg("COUNT")
            .arg(ITEMS)
            .to_owned(),
        "stream" => ::redis::cmd("XRANGE").arg(key).arg("-").arg("+").arg("COUNT").arg(ITEMS).to_owned(),
        "zset" => ::redis::cmd("ZRANGE").arg(key).arg(0).arg(ITEMS - 1).arg("WITHSCORES").to_owned(),
        _ => ::redis::cmd("LRANGE").arg(key).arg(0).arg(ITEMS - 1).to_owned(),
    };
    let reply = socket.preview(&command, PREFIX)?;
    let rows = if matches!(kind, "hash" | "set") {
        let [_, rows]: [Reply; 2] = reply.array()?.try_into().map_err(|_| Failure::Invalid)?;
        rows
    } else {
        reply
    };
    let mut rows = rows.array()?.into_iter();
    let mut sample = Vec::new();
    for _ in 0..ITEMS {
        let Some(first) = rows.next() else { break };
        let cells = match kind {
            "stream" => {
                let [id, fields]: [Reply; 2] = first.array()?.try_into().map_err(|_| Failure::Invalid)?;
                vec![redis::cell(id)?, redis::stream_fields(fields)?]
            }
            "hash" | "zset" => vec![redis::cell(first)?, redis::cell(rows.next().ok_or(Failure::Invalid)?)?],
            _ => vec![redis::cell(first)?],
        };
        sample.push(cells);
    }
    Ok(Preview::Collection { kind, rows: sample })
}
