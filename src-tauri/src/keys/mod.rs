//! Read-only, demand-driven key listings. Each listing owns its transport.
mod memcached;

use std::collections::HashSet;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::timeout;

use crate::error::{AppError, Category, Result};
use crate::hazelcast;
use crate::servers::{self, CONNECT_TIMEOUT};
use crate::storage::{ConnectionFields, ServerType};

const MAX_KEYS: usize = 100_000;
const MAX_KEY_BYTES: usize = 16 * 1024 * 1024;
// Base64 expansion with room for padding of each of the at most 64 names.
pub(crate) const MAX_ENCODED_NAMES: usize = MAX_KEY_BYTES.div_ceil(3) * 4 + 64 * 4;
const PAGE_SIZE: usize = 256;
const DUMP_LINES_PER_PAGE: usize = 4096;
const PAGE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Scope {
    Redis { database: i32 },
    Memcached,
    Hazelcast { map: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Search {
    scope: Scope,
    pattern: String,
    key_type: Option<String>,
}

impl Search {
    pub(crate) fn validate(&self, fields: &ConnectionFields) -> Result<()> {
        self.scope.validate(fields)?;
        if self.key_type.is_some() && !matches!(self.scope, Scope::Redis { .. }) {
            return Err(AppError::validation("Type filtering is available for Redis and Valkey."));
        }
        Ok(())
    }
}

impl Scope {
    pub(crate) fn validate(&self, fields: &ConnectionFields) -> Result<()> {
        match (self, fields.server_type) {
            (Self::Redis { .. }, ServerType::Redis | ServerType::Valkey)
            | (Self::Memcached, ServerType::Memcached)
            | (Self::Hazelcast { .. }, ServerType::Hazelcast) => Ok(()),
            _ => Err(AppError::validation("The key request does not match this connection's server type.")),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    keys: Vec<KeyName>,
    has_more: bool,
    capped: bool,
    key_limit: usize,
    byte_limit: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyName {
    bytes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    key_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<KeyMetadata>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyMetadata {
    kind: String,
    ttl: Ttl,
    size: Option<u64>,
    size_kind: &'static str,
    exists: bool,
}

impl KeyMetadata {
    fn missing() -> Self {
        Self { kind: String::new(), ttl: Ttl::Unavailable, size: None, size_kind: "value", exists: false }
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "state", content = "millis", rename_all = "camelCase")]
enum Ttl {
    Unavailable,
    Persistent,
    ExpiresAt(u64),
}

impl Ttl {
    fn milliseconds(ms: i64) -> Self {
        match ms {
            -1 => Self::Persistent,
            0.. => Self::ExpiresAt((crate::util::now_ms() as u64).saturating_add(ms as u64)),
            _ => Self::Unavailable,
        }
    }

    fn seconds(seconds: i64) -> Self {
        Self::milliseconds(if seconds >= 0 { seconds.saturating_mul(1000) } else { seconds })
    }
}

#[derive(Default)]
struct Seen {
    keys: HashSet<Vec<u8>>,
    bytes: usize,
    capped: bool,
}

impl Seen {
    fn insert(&mut self, raw: &[u8]) -> bool {
        if self.capped || self.keys.contains(raw) {
            return false;
        }
        if raw.len() > MAX_KEY_BYTES - self.bytes {
            self.capped = true;
            return false;
        }
        self.bytes += raw.len();
        self.keys.insert(raw.to_vec());
        self.capped = self.keys.len() == MAX_KEYS || self.bytes == MAX_KEY_BYTES;
        true
    }
}

struct Candidate {
    bytes: Vec<u8>,
    label: Option<String>,
    key_type: Option<String>,
    snapshot: Option<KeyMetadata>,
}

impl Candidate {
    fn plain(bytes: Vec<u8>) -> Self {
        Self { bytes, label: None, key_type: None, snapshot: None }
    }

    fn hazelcast(key: hazelcast::Data) -> Self {
        use hazelcast::{Decoded, Value};
        let label = match key.decode() {
            Ok(Decoded::Known(Value::String(text) | Value::Json(text))) => Some(text),
            Ok(Decoded::Known(Value::Boolean(value))) => Some(value.to_string()),
            Ok(Decoded::Known(Value::I32(value))) => Some(value.to_string()),
            Ok(Decoded::Known(Value::I64(value))) => Some(value.to_string()),
            Ok(Decoded::Known(Value::Double(value))) => Some(value.to_string()),
            _ => None,
        };
        Self { bytes: key.as_bytes().to_vec(), label, key_type: Some(key.data_type()), snapshot: None }
    }
}

#[allow(clippy::large_enum_variant)]
enum Source {
    Redis(redis::aio::MultiplexedConnection, u64),
    Memcached(memcached::Dump),
    Hazelcast(hazelcast::Client, hazelcast::KeyCursor),
}

struct Listing {
    source: Source,
    seen: Seen,
    search: Search,
}

impl Listing {
    async fn open(
        mut fields: ConnectionFields,
        address: String,
        search: Search,
        password: impl Future<Output = Result<Option<String>>>,
    ) -> Result<Self> {
        let source = match &search.scope {
            Scope::Redis { database } => {
                fields.database = *database;
                let password = password.await?;
                Source::Redis(servers::redis_connection(&fields, password.as_deref()).await?, 0)
            }
            Scope::Memcached => Source::Memcached(memcached::Dump::open(&address).await?),
            Scope::Hazelcast { map } => {
                let client =
                    hazelcast::Client::connect(&address, &fields.cluster_name).await.map_err(hazelcast_error)?;
                let cursor = client.key_cursor(map.as_str());
                Source::Hazelcast(client, cursor)
            }
        };
        Ok(Self { source, seen: Seen::default(), search })
    }

    async fn page(&mut self) -> Result<Page> {
        let mut keys = Vec::new();
        let pattern = self.search.pattern.as_bytes();
        let has_more = match &mut self.source {
            Source::Redis(client, cursor) => {
                // Skip sparse stretches server-side to avoid one IPC round trip per empty SCAN.
                for _ in 0..16 {
                    let mut scan = redis::cmd("SCAN");
                    scan.arg(*cursor).arg("COUNT").arg(PAGE_SIZE);
                    if !pattern.is_empty() {
                        scan.arg("MATCH").arg(pattern);
                    }
                    if let Some(kind) = &self.search.key_type {
                        scan.arg("TYPE").arg(kind);
                    }
                    let (next, names): (u64, Vec<Vec<u8>>) = scan.query_async(client).await.map_err(redis_error)?;
                    *cursor = next;
                    for name in names {
                        add(&mut self.seen, &mut keys, Candidate::plain(name));
                    }
                    if *cursor == 0 || !keys.is_empty() || self.seen.capped {
                        break;
                    }
                }
                *cursor != 0
            }
            Source::Memcached(dump) => {
                let mut has_more = true;
                for _ in 0..DUMP_LINES_PER_PAGE {
                    match dump.next().await? {
                        memcached::Record::End => {
                            has_more = false;
                            break;
                        }
                        memcached::Record::Key(bytes, snapshot) => {
                            if pattern.is_empty() || bytes.windows(pattern.len()).any(|window| window == pattern) {
                                add(
                                    &mut self.seen,
                                    &mut keys,
                                    Candidate { snapshot: Some(snapshot), ..Candidate::plain(bytes) },
                                );
                            }
                        }
                        memcached::Record::Acknowledged => {}
                    }
                    if keys.len() == PAGE_SIZE || self.seen.capped {
                        break;
                    }
                }
                has_more
            }
            Source::Hazelcast(client, cursor) => {
                let page = client.keys_page(cursor, PAGE_SIZE).await.map_err(hazelcast_error)?;
                for name in page.keys {
                    add(&mut self.seen, &mut keys, Candidate::hazelcast(name));
                }
                page.has_more
            }
        };
        Ok(Page {
            keys,
            has_more: has_more && !self.seen.capped,
            capped: self.seen.capped,
            key_limit: MAX_KEYS,
            byte_limit: MAX_KEY_BYTES,
        })
    }
}

fn add(seen: &mut Seen, keys: &mut Vec<KeyName>, key: Candidate) {
    let Candidate { bytes, label, key_type, snapshot } = key;
    if seen.insert(&bytes) {
        keys.push(KeyName { bytes: STANDARD.encode(bytes), label, key_type, snapshot });
    }
}

type PageReply = oneshot::Sender<Result<Page>>;

pub(crate) struct ListingHandle {
    pub(crate) id: String,
    requests: mpsc::Sender<PageReply>,
    cancel: oneshot::Sender<()>,
    finished: oneshot::Receiver<()>,
}

impl ListingHandle {
    pub(crate) fn spawn(
        id: String,
        fields: ConnectionFields,
        address: String,
        search: Search,
        password: impl Future<Output = Result<Option<String>>> + Send + 'static,
        transport: Arc<Mutex<()>>,
    ) -> Self {
        let (requests, mut pages) = mpsc::channel::<PageReply>(1);
        let (cancel, mut stopped) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = &mut stopped => {},
                _ = async {
                    let _transport = transport.lock().await;
                    let Some(mut reply) = pages.recv().await else { return };
                    let opened = timeout(CONNECT_TIMEOUT, Listing::open(fields, address, search, password)).await;
                    let mut listing = match opened.unwrap_or_else(|_| Err(servers::timeout())) {
                        Ok(listing) => listing,
                        Err(error) => { let _ = reply.send(Err(error)); return; }
                    };
                    loop {
                        let page = timeout(PAGE_TIMEOUT, listing.page()).await.unwrap_or_else(|_| Err(servers::timeout()));
                        let finished = !page.as_ref().is_ok_and(|page| page.has_more);
                        if finished {
                            // Release the socket before confirming completion or the cap.
                            drop(listing);
                            let _ = reply.send(page);
                            break;
                        }
                        if reply.send(page).is_err() {
                            break;
                        }
                        let Some(next) = pages.recv().await else { break };
                        reply = next;
                    }
                } => {},
            }
            drop(done);
        });
        Self { id, requests, cancel, finished }
    }

    pub(crate) fn next(&self) -> Result<oneshot::Receiver<Result<Page>>> {
        let (reply, received) = oneshot::channel();
        self.requests.try_send(reply).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => AppError::validation("A key page is already queued."),
            mpsc::error::TrySendError::Closed(_) => listing_stopped(),
        })?;
        Ok(received)
    }

    pub(crate) async fn stop(self) {
        drop(self.cancel);
        let _ = self.finished.await;
    }
}

pub(crate) fn listing_stopped() -> AppError {
    AppError::new(Category::Cancelled, "Key listing stopped.")
}

pub(crate) enum ReadClient {
    Redis(redis::aio::MultiplexedConnection, i32),
    Hazelcast(Box<hazelcast::Client>),
}

impl ReadClient {
    pub(crate) async fn hazelcast<'a>(
        cached: &'a mut Option<Self>,
        address: &str,
        cluster: &str,
    ) -> Result<&'a mut hazelcast::Client> {
        if cached.is_none() {
            let mut client = hazelcast::Client::connect(address, cluster).await.map_err(hazelcast_error)?;
            client.disable_read_retries();
            *cached = Some(Self::Hazelcast(Box::new(client)));
        }
        match cached.as_mut() {
            Some(Self::Hazelcast(client)) => Ok(client),
            _ => Err(invalid_reply()),
        }
    }
}

pub(crate) async fn maps(cached: &mut Option<ReadClient>, address: &str, cluster: &str) -> Result<Vec<String>> {
    ReadClient::hazelcast(cached, address, cluster).await?.list_maps().await.map_err(hazelcast_error)
}

pub(crate) async fn inspect(
    cached: &mut Option<ReadClient>,
    mut fields: ConnectionFields,
    address: String,
    scope: Scope,
    names: Vec<String>,
    include_size: bool,
    password: impl Future<Output = Result<Option<String>>>,
) -> Result<Vec<KeyMetadata>> {
    scope.validate(&fields)?;
    let mut total = 0;
    let mut keys = Vec::with_capacity(names.len());
    for encoded in &names {
        let bytes = STANDARD.decode(encoded).map_err(|_| AppError::validation("Invalid key bytes."))?;
        total += bytes.len();
        if total > MAX_KEY_BYTES {
            return Err(AppError::validation("The key metadata request exceeds 16 MiB of names."));
        }
        keys.push(bytes);
    }
    match scope {
        Scope::Redis { database } => {
            if cached.is_none() {
                fields.database = database;
                let password = password.await?;
                let client = servers::redis_connection(&fields, password.as_deref()).await?;
                *cached = Some(ReadClient::Redis(client, database));
            }
            let Some(ReadClient::Redis(client, selected)) = cached else { return Err(invalid_reply()) };
            if *selected != database {
                servers::select_database(client, database).await?;
                *selected = database;
            }
            redis_metadata(client, &keys, include_size).await
        }
        Scope::Memcached if keys.len() == 1 && include_size => {
            Ok(vec![memcached::inspect(&address, &keys[0], &names[0]).await?])
        }
        Scope::Hazelcast { map } if keys.len() == 1 && include_size => {
            let key = hazelcast::Data::from_bytes(keys.pop().unwrap())
                .map_err(|_| AppError::validation("Invalid Hazelcast key bytes."))?;
            let client = ReadClient::hazelcast(cached, &address, &fields.cluster_name).await?;
            let entry = client.entry_view(&map, &key).await.map_err(hazelcast_error)?;
            Ok(vec![entry.map_or_else(KeyMetadata::missing, |entry| KeyMetadata {
                kind: entry.value.data_type(),
                ttl: entry.remaining_ttl.map_or(Ttl::Persistent, |ttl| Ttl::milliseconds(ttl.as_millis() as i64)),
                size: Some(entry.value.as_bytes().len() as u64),
                size_kind: "serialized value",
                exists: true,
            })])
        }
        _ => Err(AppError::validation("Open one key at a time on this server.")),
    }
}

async fn redis_metadata(
    client: &mut redis::aio::MultiplexedConnection,
    keys: &[Vec<u8>],
    include_size: bool,
) -> Result<Vec<KeyMetadata>> {
    let mut pipeline = redis::pipe();
    for key in keys {
        pipeline.cmd("TYPE").arg(key).cmd("PTTL").arg(key);
    }
    let result: Vec<redis::Value> = pipeline.query_async(client).await.map_err(redis_error)?;
    if result.len() != 2 * keys.len() {
        return Err(invalid_reply());
    }
    let mut metadata = Vec::with_capacity(keys.len());
    for pair in result.as_chunks::<2>().0 {
        let kind = redis::from_redis_value_ref::<String>(&pair[0]).map_err(|_| invalid_reply())?;
        let ttl = redis::from_redis_value_ref::<i64>(&pair[1]).map_err(|_| invalid_reply())?;
        if kind == "none" || ttl == -2 {
            metadata.push(KeyMetadata::missing());
        } else {
            let kind = if kind.len() <= 64 && kind.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)) {
                kind
            } else {
                "unknown".into()
            };
            metadata.push(KeyMetadata {
                kind,
                ttl: Ttl::milliseconds(ttl),
                size: None,
                size_kind: "memory",
                exists: true,
            });
        }
    }
    if include_size && metadata.iter().any(|info| info.exists) {
        let mut sizes = redis::pipe();
        for (key, info) in keys.iter().zip(&metadata) {
            if info.exists {
                sizes.cmd("MEMORY").arg("USAGE").arg(key).arg("SAMPLES").arg(5);
            }
        }
        // An unavailable estimate (for example an ACL denying MEMORY) should
        // not discard TYPE and PTTL for this batch.
        let estimates: Vec<redis::RedisResult<Option<u64>>> =
            sizes.ignore_errors().query_async(client).await.map_err(redis_error)?;
        for (info, estimate) in metadata.iter_mut().filter(|info| info.exists).zip(estimates) {
            info.size = estimate.ok().flatten();
        }
    }
    Ok(metadata)
}

fn redis_error(error: redis::RedisError) -> AppError {
    if error.is_timeout() {
        servers::timeout()
    } else if error.code() == Some("NOPERM") {
        AppError::new(Category::PermissionDenied, "Redis or Valkey denied permission for this key request (NOPERM).")
    } else if error.is_io_error() || error.is_connection_dropped() {
        servers::dropped()
    } else if error.code() == Some("ERR") {
        AppError::new(
            Category::ListingRefused,
            "Redis or Valkey refused the key request. Check server support for the selected options.",
        )
    } else {
        servers::redis_request_error(&error)
    }
}

fn hazelcast_error(error: hazelcast::Error) -> AppError {
    use hazelcast::Error;
    match error {
        Error::Io(_) | Error::Connect(_) | Error::Disconnected => servers::dropped(),
        Error::Timeout(_) => servers::timeout(),
        Error::Server(causes) if causes.iter().any(|cause| cause.class.ends_with("SecurityException")) => {
            AppError::new(Category::PermissionDenied, "Hazelcast denied permission for this key request.")
        }
        _ => invalid_reply(),
    }
}

fn invalid_reply() -> AppError {
    AppError::new(Category::ListingRefused, "The server did not return readable key metadata.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupe_uses_exact_bytes_and_either_limit_stops_the_list() {
        let mut seen = Seen::default();
        let mut page = Vec::new();
        for name in [b"a:\0\xff".as_slice(), b"a:\0\xff", b"a:\0\xfe", b""] {
            add(&mut seen, &mut page, Candidate::plain(name.to_vec()));
        }
        assert_eq!(page.len(), 3);
        assert_eq!(STANDARD.decode(&page[0].bytes).unwrap(), b"a:\0\xff");
        assert_eq!(STANDARD.decode(&page[1].bytes).unwrap(), b"a:\0\xfe");
        assert!(page[2].bytes.is_empty());
        assert!(seen.insert(&vec![b'x'; MAX_KEY_BYTES - seen.bytes]));
        assert!(seen.capped);
        assert!(!seen.insert(b"other"));

        let mut seen = Seen::default();
        for index in 0..MAX_KEYS {
            assert!(seen.insert(&index.to_le_bytes()));
        }
        assert!(seen.capped);
        assert!(!seen.insert(&MAX_KEYS.to_le_bytes()));
        assert_eq!(seen.keys.len(), MAX_KEYS);
    }
}
