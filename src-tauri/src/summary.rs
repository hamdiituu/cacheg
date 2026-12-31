use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;

use serde::Serialize;

use crate::console::{memcached, reply};
use crate::error::Result;
use crate::keys::values::resp::CancelSocket;
use crate::keys::{DatabaseInfo, parse_keyspace};
use crate::servers::{self, CONNECT_TIMEOUT, ServerDetails};
use crate::storage::{ConnectionFields, ServerType};

const MAP_LIMIT: usize = 16;
const SUMMARY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    version: Option<String>,
    mode: Option<&'static str>,
    uptime_seconds: Option<u64>,
    memory_bytes: Option<u64>,
    memory_limit_bytes: Option<u64>,
    clients: Option<u64>,
    databases: Option<Vec<DatabaseInfo>>,
    hit_rate: Option<f64>,
    items: Option<u64>,
    evictions: Option<u64>,
    members: Option<usize>,
    maps: Option<Vec<MapSize>>,
    map_limit: Option<usize>,
    maps_limited: bool,
}

#[derive(Serialize)]
struct MapSize {
    name: String,
    size: Option<u32>,
}

pub(crate) async fn read(
    mut fields: ConnectionFields,
    details: ServerDetails,
    credential: impl Future<Output = Result<Option<String>>>,
) -> Result<Summary> {
    if fields.server_type == ServerType::Hazelcast {
        let mut client = crate::hazelcast::Client::connect_with_timeout(
            &details.address,
            &fields.cluster_name,
            servers::PROBE_TIMEOUT,
        )
        .await
        .map_err(|_| servers::dropped())?;
        client.disable_read_retries();
        let listed = client.list_maps().await.ok();
        let versions = servers::safe_version(client.server_version(), None).or(details.version);
        let mut summary = Summary {
            version: versions,
            members: client.member_count(),
            map_limit: Some(MAP_LIMIT),
            ..Summary::default()
        };
        if let Some(names) = listed {
            summary.maps_limited = names.len() > MAP_LIMIT;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
            let mut maps = Vec::new();
            for name in names.into_iter().take(MAP_LIMIT) {
                let size = if tokio::time::Instant::now() < deadline {
                    tokio::time::timeout_at(deadline, client.map_size(&name)).await.ok().and_then(|value| value.ok())
                } else {
                    None
                };
                maps.push(MapSize { name, size });
            }
            summary.maps = Some(maps);
        }
        return Ok(summary);
    }

    let secret = credential.await?;
    fields.database = 0;
    let cancel = CancelSocket::default();
    let factory = cancel.factory();
    let task = tokio::task::spawn_blocking(move || {
        if fields.server_type == ServerType::Memcached {
            let mut connection = factory.open(&details.address, false, false, None)?;
            let request = memcached::request(&[b"stats".to_vec()])?;
            let reply =
                reply::memcached(&mut connection, &request.bytes, CONNECT_TIMEOUT, |reader| request.response(reader))
                    .map_err(|_| servers::dropped())?;
            let raw = reply.pairs().unwrap_or_default();
            let stats: HashMap<_, _> = raw
                .into_iter()
                .filter_map(|(key, value)| {
                    let value = match value {
                        reply::Reply::Number(number) => number,
                        _ => value.text()?,
                    };
                    Some((key.text()?, value))
                })
                .collect();
            let count = |name| stats.get(name).and_then(|value| value.parse::<u64>().ok());
            Ok(Summary {
                version: stats.get("version").and_then(|value| servers::safe_version(value, None)).or(details.version),
                uptime_seconds: count("uptime"),
                memory_bytes: count("bytes"),
                memory_limit_bytes: count("limit_maxbytes"),
                items: count("curr_items"),
                clients: count("curr_connections"),
                evictions: count("evictions"),
                hit_rate: hit_rate(count("get_hits"), count("get_misses")),
                ..Summary::default()
            })
        } else {
            let mut connection = factory.connect(&fields, secret.as_deref())?;
            let reply =
                reply::redis(&mut connection, &redis::cmd("INFO"), CONNECT_TIMEOUT).map_err(|_| servers::dropped())?;
            Ok(redis_summary(reply.text(), details, secret.as_deref()))
        }
    });
    tokio::time::timeout(SUMMARY_TIMEOUT, task)
        .await
        .map_err(|_| servers::timeout())?
        .map_err(|_| servers::dropped())?
}

fn redis_summary(info: Option<&str>, details: ServerDetails, secret: Option<&str>) -> Summary {
    let fields: HashMap<&str, &str> =
        info.unwrap_or_default().lines().filter_map(|line| line.split_once(':')).collect();
    let count = |name| fields.get(name).and_then(|value| value.parse::<u64>().ok());
    let version = fields
        .get("valkey_version")
        .or_else(|| (details.server_type != ServerType::Valkey).then(|| fields.get("redis_version")).flatten())
        .and_then(|value| servers::safe_version(value, secret));
    Summary {
        version: version.or(details.version),
        mode: servers::mode(fields.get("redis_mode").copied()).or(details.mode),
        uptime_seconds: count("uptime_in_seconds"),
        memory_bytes: count("used_memory"),
        memory_limit_bytes: count("maxmemory"),
        clients: count("connected_clients"),
        databases: info.and_then(parse_keyspace),
        hit_rate: hit_rate(count("keyspace_hits"), count("keyspace_misses")),
        ..Summary::default()
    }
}

fn hit_rate(hits: Option<u64>, misses: Option<u64>) -> Option<f64> {
    let hits = hits? as f64;
    let total = hits + misses? as f64;
    (total > 0.0).then_some(hits / total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_metrics_do_not_become_zero() {
        assert_eq!(hit_rate(Some(1), None), None);
        assert_eq!(hit_rate(Some(0), Some(0)), None);
        assert_eq!(hit_rate(Some(0), Some(8)), Some(0.0));
        let details = ServerDetails {
            server_type: ServerType::Redis,
            version: None,
            address: String::new(),
            mode: None,
            json: false,
            duration_ms: 0,
        };
        let summary = redis_summary(Some("used_memory:0\r\nmaxmemory:not-a-number\r\n"), details, None);
        assert_eq!(summary.memory_bytes, Some(0));
        assert_eq!(summary.memory_limit_bytes, None);
        assert!(summary.databases.is_none());
    }
}
