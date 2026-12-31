//! Small synchronous-in-flight CP2 client on Tokio. See docs/hazelcast.md for limits.

mod data;
mod wire;

use std::{
    collections::{BTreeSet, VecDeque},
    fmt, io,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use tokio::{
    io::AsyncWriteExt,
    net::TcpStream,
    time::{sleep, timeout},
};

pub(crate) use data::encode_scalar;
pub use data::{Data, Decoded, Value};
use wire::{
    BACKUP_EVENT, BEGIN, END, EVENT, EVENT_HEADER, Message, NULL, RESPONSE_HEADER, Reader, Request, field, int, long,
};

const AUTHENTICATE: i32 = 0x000100;
const CLUSTER_VIEW: i32 = 0x000300;
const MEMBERS_VIEW: i32 = 0x000302;
const PARTITIONS_VIEW: i32 = 0x000303;
const CREATE_PROXY: i32 = 0x000400;
const DESTROY_PROXY: i32 = 0x000500;
const DISTRIBUTED_OBJECTS: i32 = 0x000800;
const PING: i32 = 0x000b00;
const MAP_GET: i32 = 0x010200;
const MAP_REPLACE_IF_SAME: i32 = 0x010500;
const MAP_REMOVE_IF_SAME: i32 = 0x010800;
const MAP_PUT_IF_ABSENT: i32 = 0x010e00;
const MAP_TRY_LOCK: i32 = 0x011100;
const MAP_UNLOCK: i32 = 0x011300;
const MAP_DELETE: i32 = 0x010900;
const MAP_SET: i32 = 0x010f00;
const MAP_SIZE: i32 = 0x012a00;
const MAP_ENTRY_VIEW: i32 = 0x011d00;
const MAP_FETCH_KEYS: i32 = 0x013700;
const MAP_SET_TTL: i32 = 0x014300;
const MAP_SERVICE: &[u8] = b"hz:impl:mapService";
const ANY_MEMBER: i32 = -1;
const THREAD_ID: [u8; 8] = 1i64.to_le_bytes();
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_PAGE_SIZE: usize = 256;
const FETCHES_PER_PAGE: usize = 16;
const INITIAL_POINTER: (i32, i32) = (i32::MAX, -1);
const MAX_POINTERS: usize = 128;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Connect(io::Error),
    Timeout(&'static str),
    Protocol(&'static str),
    Limit(&'static str),
    EntryTooLarge { size: usize, type_id: i32, observed: EntryRevision },
    InvalidInput(&'static str),
    Authentication(String),
    WrongClusterName,
    UnknownWriteOutcome,
    Disconnected,
    Server(Vec<ServerCause>),
}

#[derive(Debug)]
pub struct ServerCause {
    pub code: i32,
    pub class: String,
    pub message: Option<String>,
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(out, "Hazelcast I/O: {err}"),
            Self::Connect(err) => write!(out, "Hazelcast connect: {err}"),
            Self::Timeout(stage) => write!(out, "Hazelcast {stage} timed out"),
            Self::Protocol(reason) => write!(out, "Hazelcast protocol: {reason}"),
            Self::EntryTooLarge { .. } => out.write_str("Hazelcast entry exceeds the value limit"),
            Self::Limit(what) => write!(out, "Hazelcast limit exceeded: {what}"),
            Self::InvalidInput(reason) => write!(out, "Invalid input: {reason}"),
            Self::Authentication(reason) => {
                write!(out, "Hazelcast authentication failed: {reason}")
            }
            Self::WrongClusterName => out.write_str("Hazelcast member rejected the cluster name"),
            Self::UnknownWriteOutcome => out.write_str("The connection was lost before Hazelcast confirmed the write"),
            Self::Disconnected => out.write_str("Hazelcast connection closed; reconnect before continuing"),
            Self::Server(causes) => {
                out.write_str("Hazelcast server error")?;
                for cause in causes {
                    write!(out, ": {} ({})", cause.class, cause.code)?;
                    if let Some(message) = &cause.message {
                        write!(out, ": {message}")?;
                    }
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) | Self::Connect(err) => Some(err),
            _ => None,
        }
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl Error {
    fn partition_moved(&self) -> bool {
        matches!(self, Self::Server(causes)
            if causes.iter().any(|cause| matches!(cause.code, 39 | 53 | 62 | 82)))
    }
}

/// The original CP2 UUID bytes for a non-null member.
pub type MemberId = [u8; 16];

struct Transport {
    socket: TcpStream,
    reader: Reader,
}

pub struct Client {
    transport: Option<Transport>,
    seed_address: String,
    active_address: String,
    cluster_name: String,
    server_version: String,
    member_version: Option<i32>,
    members: Vec<String>,
    correlation: i64,
    view_listener: i64,
    deadline: Duration,
    retry_reads: bool,
    retry_rejected_writes: bool,
    entry_limit: Option<usize>,
    partition_count: i32,
    cluster: [u8; 17],
    member: MemberId,
    partition_version: Option<i32>,
    owners: Vec<Option<MemberId>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct EntryView {
    pub value: Data,
    /// Estimated from the server's entry view and the local wall clock.
    /// None represents an unlimited TTL. A missing key has no EntryView.
    pub remaining_ttl: Option<Duration>,
    observed: EntryRevision,
}

pub(crate) struct LimitedEntry {
    pub(crate) value: Option<Data>,
    pub(crate) expiry: Option<u64>,
    pub(crate) observed: EntryRevision,
    pub(crate) size: usize,
    pub(crate) kind: String,
}

impl EntryView {
    pub(crate) fn expiry_ms(&self) -> Option<u64> {
        self.observed.expiry
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EntryRevision {
    created: i64,
    updated: i64,
    version: i64,
    expiry: Option<u64>,
}

/// In-memory position for one map. Retain it between pages.
#[derive(Clone)]
pub struct KeyCursor {
    map: String,
    cluster: [u8; 17],
    partition_count: i32,
    partition: i32,
    pointers: Vec<(i32, i32)>,
    pending: VecDeque<Data>,
}

pub struct KeyPage {
    pub keys: Vec<Data>,
    /// An empty page can still have more partitions to visit.
    pub has_more: bool,
}

impl Client {
    pub async fn connect(address: impl ToString, cluster_name: &str) -> Result<Self> {
        Self::connect_with_timeout(address, cluster_name, DEFAULT_TIMEOUT).await
    }

    pub async fn connect_with_timeout(address: impl ToString, cluster_name: &str, deadline: Duration) -> Result<Self> {
        let address = address.to_string();
        Self::open(&address, &address, cluster_name, deadline).await
    }

    async fn open(address: &str, seed_address: &str, cluster_name: &str, deadline: Duration) -> Result<Self> {
        let mut socket = timeout(deadline, TcpStream::connect(address))
            .await
            .map_err(|_| Error::Timeout("connect"))?
            .map_err(Error::Connect)?;
        socket.set_nodelay(true)?;
        timeout(deadline, socket.write_all(b"CP2")).await.map_err(|_| Error::Timeout("preamble"))??;
        let mut client = Self {
            transport: Some(Transport { socket, reader: Reader::default() }),
            seed_address: seed_address.into(),
            active_address: address.into(),
            cluster_name: cluster_name.into(),
            server_version: String::new(),
            member_version: None,
            members: Vec::new(),
            correlation: 0,
            view_listener: 0,
            deadline,
            retry_reads: true,
            retry_rejected_writes: true,
            entry_limit: None,
            partition_count: 0,
            cluster: [0; 17],
            member: [0; 16],
            partition_version: None,
            owners: Vec::new(),
        };
        // Nullable UUID, serialization v1, unisocket routing, CP-direct disabled.
        let mut auth = vec![0; 20];
        auth[1..17].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        auth[2] = (auth[2] & 0x0f) | 0x40;
        auth[16] = (auth[16] & 0x3f) | 0x80;
        auth[17] = 1;
        let mut response = client
            .exchange(
                AUTHENTICATE,
                &Request::new(AUTHENTICATE, ANY_MEMBER, auth),
                &[
                    (0, cluster_name.as_bytes()),
                    (NULL, b""),
                    (NULL, b""),
                    (0, b"RUST"),
                    (0, env!("CARGO_PKG_VERSION").as_bytes()),
                    (0, b"CacheG"),
                    (BEGIN, b""),
                    (END, b""),
                ],
            )
            .await?;
        let fixed = &response.initial.bytes;
        match field::<1>(fixed, RESPONSE_HEADER)?[0] {
            0 => {}
            1 => return Err(Error::WrongClusterName),
            2 => {
                return Err(Error::Authentication("serialization version mismatch".into()));
            }
            3 => {
                return Err(Error::Authentication("client is not allowed in the cluster".into()));
            }
            _ => return Err(Error::Protocol("unknown authentication status")),
        }
        let member = uuid(&field::<17>(fixed, RESPONSE_HEADER + 1)?)?
            .ok_or(Error::Protocol("authentication response has no member UUID"))?;
        let count = int(fixed, RESPONSE_HEADER + 19)?;
        if !(1..=65_536).contains(&count) {
            return Err(Error::Protocol("invalid partition count"));
        }
        client.cluster = field(fixed, RESPONSE_HEADER + 23)?;
        if uuid(&client.cluster)?.is_none() {
            return Err(Error::Protocol("authentication response has no cluster UUID"));
        }
        client.member = member;
        client.partition_count = count;
        client.owners.resize(count as usize, None);
        if response.peek(NULL) {
            response.marker(NULL)?;
        } else {
            response.marker(BEGIN)?;
            response.skip_to_end()?;
        }
        client.server_version = response.string()?;
        client.view_listener = client.correlation + 1;
        client.exchange(CLUSTER_VIEW, &Request::new(CLUSTER_VIEW, ANY_MEMBER, vec![]), &[]).await?;
        Ok(client)
    }

    pub(crate) fn disable_read_retries(&mut self) {
        self.retry_reads = false;
    }

    pub(crate) fn disable_write_retries(&mut self) {
        self.retry_rejected_writes = false;
    }

    pub fn server_version(&self) -> &str {
        &self.server_version
    }

    pub fn active_address(&self) -> &str {
        &self.active_address
    }

    pub async fn reconnect(&mut self) -> Result<()> {
        let mut candidates = self.members.clone();
        candidates.retain(|address| address != &self.active_address && address != &self.seed_address);
        candidates.insert(0, self.seed_address.clone());
        if self.active_address != self.seed_address {
            candidates.push(self.active_address.clone());
        }
        let mut last_error = Error::Disconnected;
        for (index, delay) in [50, 150, 400, 800].into_iter().enumerate() {
            sleep(Duration::from_millis(delay)).await;
            let address = &candidates[index % candidates.len()];
            let attempt =
                timeout(self.deadline, Self::open(address, &self.seed_address, &self.cluster_name, self.deadline));
            match attempt.await {
                Ok(Ok(client)) => {
                    *self = client;
                    return Ok(());
                }
                Ok(Err(error)) => last_error = error,
                Err(_) => last_error = Error::Timeout("reconnect"),
            }
        }
        Err(last_error)
    }

    pub async fn probe(&mut self) -> Result<()> {
        self.exchange(PING, &Request::new(PING, ANY_MEMBER, vec![]), &[]).await?.finish()
    }

    /// Call periodically while idle to keep the connection active and process events.
    pub async fn ping(&mut self) -> Result<()> {
        self.call(PING, ANY_MEMBER, vec![], &[]).await?.finish()
    }

    pub fn connected_member(&self) -> MemberId {
        self.member
    }

    pub fn partition_for(&self, key: &Data) -> i32 {
        key.partition(self.partition_count)
    }

    /// Latest partition view received during a request, indexed by partition number.
    pub fn partition_owners(&self) -> &[Option<MemberId>] {
        &self.owners
    }

    pub(crate) fn member_count(&self) -> Option<usize> {
        self.member_version.map(|_| self.members.len())
    }

    pub(crate) async fn map_size(&mut self, map: &str) -> Result<u32> {
        let response = self.call(MAP_SIZE, ANY_MEMBER, vec![], &[(0, map.as_bytes())]).await?;
        let size = u32::try_from(int(&response.initial.bytes, RESPONSE_HEADER)?)
            .map_err(|_| Error::Protocol("negative map size"))?;
        response.finish()?;
        Ok(size)
    }

    pub async fn list_maps(&mut self) -> Result<Vec<String>> {
        let mut response = self.call(DISTRIBUTED_OBJECTS, ANY_MEMBER, vec![], &[]).await?;
        response.marker(BEGIN)?;
        let mut names = BTreeSet::new();
        while !response.peek(END) {
            response.marker(BEGIN)?;
            let service = response.value()?;
            let name = response.string()?;
            response.skip_to_end()?;
            if service == MAP_SERVICE && !name.starts_with("__") {
                names.insert(name);
            }
        }
        response.marker(END)?;
        response.finish()?;
        Ok(names.into_iter().collect())
    }

    pub async fn create_map(&mut self, map: &str) -> Result<()> {
        self.proxy(CREATE_PROXY, map).await
    }

    pub async fn destroy_map(&mut self, map: &str) -> Result<()> {
        self.proxy(DESTROY_PROXY, map).await
    }

    async fn proxy(&mut self, kind: i32, map: &str) -> Result<()> {
        self.call(kind, ANY_MEMBER, vec![], &[(0, map.as_bytes()), (0, MAP_SERVICE)]).await?.finish()
    }

    pub async fn get(&mut self, map: &str, key: &Data) -> Result<Option<Data>> {
        let mut response = self.map_call(MAP_GET, map, key, THREAD_ID.to_vec(), None).await?;
        let value = if response.peek(NULL) {
            response.marker(NULL)?;
            None
        } else {
            Some(Data::from_bytes(response.value()?)?)
        };
        response.finish()?;
        Ok(value)
    }

    /// TTL zero leaves the entry unlimited. Only supported typed values can be written.
    pub async fn set(&mut self, map: &str, key: &Data, value: &Value, ttl: Duration) -> Result<()> {
        let mut fixed = THREAD_ID.to_vec();
        fixed.extend(ttl_bytes(ttl)?);
        let value = value.encode()?;
        self.map_call(MAP_SET, map, key, fixed, Some(&value)).await?.finish()
    }

    pub async fn set_ttl(&mut self, map: &str, key: &Data, ttl: Duration) -> Result<bool> {
        let response = self.map_call(MAP_SET_TTL, map, key, ttl_bytes(ttl)?.to_vec(), None).await?;
        let updated = boolean(field::<1>(&response.initial.bytes, RESPONSE_HEADER)?[0])?;
        response.finish()?;
        Ok(updated)
    }

    pub async fn delete(&mut self, map: &str, key: &Data) -> Result<()> {
        self.map_call(MAP_DELETE, map, key, THREAD_ID.to_vec(), None).await?.finish()
    }

    // Map.SetTtl has no thread field and uses thread zero on the member.
    const EDIT_THREAD: [u8; 8] = 0i64.to_le_bytes();

    pub(crate) async fn try_edit_lock(&mut self, map: &str, key: &Data) -> Result<bool> {
        let mut fixed = Self::EDIT_THREAD.to_vec();
        fixed.extend(30_000i64.to_le_bytes()); // bounded lease, including after a lost connection
        fixed.extend(0i64.to_le_bytes()); // fail immediately when another client holds the lock
        fixed.extend(1i64.to_le_bytes());
        bool_response(self.map_call(MAP_TRY_LOCK, map, key, fixed, None).await?)
    }

    pub(crate) async fn unlock_edit(&mut self, map: &str, key: &Data) -> Result<()> {
        if self.transport.is_none() {
            return Err(Error::Disconnected);
        }
        let mut fixed = Self::EDIT_THREAD.to_vec();
        fixed.extend(2i64.to_le_bytes());
        self.map_call(MAP_UNLOCK, map, key, fixed, None).await?.finish()
    }

    pub(crate) async fn put_if_absent(&mut self, map: &str, key: &Data, value: &Data, ttl: Duration) -> Result<bool> {
        let mut fixed = Self::EDIT_THREAD.to_vec();
        fixed.extend(ttl_bytes(ttl)?);
        let mut response = self.map_call(MAP_PUT_IF_ABSENT, map, key, fixed, Some(value)).await?;
        let inserted = response.peek(NULL);
        if inserted {
            response.marker(NULL)?;
        } else {
            response.value()?;
        }
        response.finish()?;
        Ok(inserted)
    }

    pub(crate) async fn replace_if_same(&mut self, map: &str, key: &Data, old: &Data, new: &Data) -> Result<bool> {
        let fields = [(0, map.as_bytes()), (0, key.as_bytes()), (0, old.as_bytes()), (0, new.as_bytes())];
        bool_response(
            self.call(MAP_REPLACE_IF_SAME, self.partition_for(key), Self::EDIT_THREAD.to_vec(), &fields).await?,
        )
    }

    pub(crate) async fn remove_if_same(&mut self, map: &str, key: &Data, old: &Data) -> Result<bool> {
        bool_response(self.map_call(MAP_REMOVE_IF_SAME, map, key, Self::EDIT_THREAD.to_vec(), Some(old)).await?)
    }

    pub async fn entry_view(&mut self, map: &str, key: &Data) -> Result<Option<EntryView>> {
        let mut response = self.map_call(MAP_ENTRY_VIEW, map, key, THREAD_ID.to_vec(), None).await?;
        if response.peek(NULL) {
            response.marker(NULL)?;
            response.finish()?;
            return Ok(None);
        }
        response.marker(BEGIN)?;
        let fixed = response.value()?;
        let observed = entry_revision(&fixed, &response.initial.bytes)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::InvalidInput("system clock before Unix epoch"))?;
        let remaining_ttl =
            observed.expiry.map(|expires| Duration::from_millis(expires.saturating_sub(now.as_millis() as u64)));
        let _raw_key = Data::from_bytes(response.value()?)?;
        let value = Data::from_bytes(response.value()?)?;
        response.skip_to_end()?;
        response.finish()?;
        Ok(Some(EntryView { value, remaining_ttl, observed }))
    }

    pub(crate) async fn entry_view_with_limit(
        &mut self,
        map: &str,
        key: &Data,
        limit: usize,
    ) -> Result<Option<LimitedEntry>> {
        self.entry_limit = Some(limit);
        let result = self.entry_view(map, key).await;
        self.entry_limit = None;
        match result {
            Ok(entry) => Ok(entry.map(|entry| LimitedEntry {
                size: entry.value.as_bytes().len(),
                kind: entry.value.data_type(),
                expiry: entry.observed.expiry,
                observed: entry.observed,
                value: Some(entry.value),
            })),
            Err(Error::EntryTooLarge { size, type_id, observed }) => Ok(Some(LimitedEntry {
                value: None,
                size,
                kind: Data::type_name(type_id),
                expiry: observed.expiry,
                observed,
            })),
            Err(error) => Err(error),
        }
    }

    pub fn key_cursor(&self, map: impl Into<String>) -> KeyCursor {
        KeyCursor {
            map: map.into(),
            cluster: self.cluster,
            partition_count: self.partition_count,
            partition: 0,
            pointers: vec![INITIAL_POINTER],
            pending: VecDeque::new(),
        }
    }

    pub async fn keys_page(&mut self, cursor: &mut KeyCursor, limit: usize) -> Result<KeyPage> {
        if self.transport.is_none() {
            self.reconnect().await?;
        }
        if cursor.cluster != self.cluster || cursor.partition_count != self.partition_count {
            return Err(Error::InvalidInput("cursor belongs to a different cluster"));
        }
        if !(1..=MAX_PAGE_SIZE).contains(&limit) {
            return Err(Error::InvalidInput("key page size must be 1..=256"));
        }
        for _ in 0..FETCHES_PER_PAGE {
            if !cursor.pending.is_empty() || cursor.partition == self.partition_count {
                break;
            }
            let mut encoded = Vec::new();
            for (index, size) in &cursor.pointers {
                encoded.extend(index.to_le_bytes());
                encoded.extend(size.to_le_bytes());
            }
            let response = self
                .call(
                    MAP_FETCH_KEYS,
                    cursor.partition,
                    (limit as i32).to_le_bytes().to_vec(),
                    &[(0, cursor.map.as_bytes()), (0, &encoded)],
                )
                .await?;
            cursor.advance(response)?;
        }
        // The member can finish a whole hash bucket even if it exceeds the request.
        let keys = cursor.pending.drain(..limit.min(cursor.pending.len())).collect();
        Ok(KeyPage { keys, has_more: !cursor.pending.is_empty() || cursor.partition < self.partition_count })
    }

    async fn map_call(
        &mut self,
        kind: i32,
        map: &str,
        key: &Data,
        fixed: Vec<u8>,
        value: Option<&Data>,
    ) -> Result<Message> {
        let mut fields = vec![(0, map.as_bytes()), (0, key.as_bytes())];
        if let Some(value) = value {
            fields.push((0, value.as_bytes()));
        }
        if self.transport.is_none() {
            self.reconnect().await?;
        }
        self.call(kind, self.partition_for(key), fixed, &fields).await
    }

    async fn call(&mut self, kind: i32, partition: i32, fixed: Vec<u8>, fields: &[(u16, &[u8])]) -> Result<Message> {
        if self.transport.is_none() {
            self.reconnect().await?;
        }
        let request = Request::new(kind, partition, fixed);
        let write = is_write(kind);
        let mut retried_read = false;
        let mut delays = [25, 50, 100].into_iter();
        loop {
            let result = self.exchange(kind, &request, fields).await;
            if self.retry_reads
                && !write
                && !retried_read
                && self.transport.is_none()
                && !matches!(result, Err(Error::EntryTooLarge { .. }))
            {
                let cluster = self.cluster;
                self.reconnect().await?;
                if partition >= 0 && cluster != self.cluster {
                    return Err(Error::Disconnected);
                }
                retried_read = true;
                continue;
            }
            if (!write || self.retry_rejected_writes)
                && partition >= 0
                && result.as_ref().is_err_and(|error| error.partition_moved())
                && let Some(delay) = delays.next()
            {
                // Same gateway, new invocation. The member resolves the current owner.
                sleep(Duration::from_millis(delay)).await;
                continue;
            }
            return result;
        }
    }

    async fn exchange(&mut self, kind: i32, request: &Request, fields: &[(u16, &[u8])]) -> Result<Message> {
        self.correlation = self.correlation.wrapping_add(1);
        let encoded = request.encode(self.correlation, fields)?;
        // A timeout or cancellation can leave a partially transferred message.
        let mut transport = self.transport.take().ok_or(Error::Disconnected)?;
        let result = timeout(self.deadline, async {
            transport.socket.write_all(&encoded).await?;
            self.receive(kind, &mut transport).await
        })
        .await
        .unwrap_or(Err(Error::Timeout("request")));
        if matches!(result, Ok(_) | Err(Error::Server(_))) {
            self.transport = Some(transport);
            return result;
        }
        if is_write(kind) {
            return Err(Error::UnknownWriteOutcome);
        }
        result
    }

    async fn receive(&mut self, expected: i32, transport: &mut Transport) -> Result<Message> {
        loop {
            transport.reader.entry_limit = self
                .entry_limit
                .filter(|_| expected == MAP_ENTRY_VIEW)
                .map(|limit| (expected + 1, self.correlation, limit));
            let message = transport.reader.message(&mut transport.socket).await?;
            let fixed = &message.initial.bytes;
            let kind = int(fixed, 0)?;
            let correlation = long(fixed, 4)?;
            if message.initial.flags & BACKUP_EVENT != 0 {
                continue;
            }
            if message.initial.flags & EVENT != 0 {
                if correlation == self.view_listener {
                    match kind {
                        PARTITIONS_VIEW => self.update_partitions(message)?,
                        MEMBERS_VIEW => self.update_members(message)?,
                        _ => {}
                    }
                }
                continue;
            }
            if correlation != self.correlation {
                return Err(Error::Protocol("unexpected response correlation id"));
            }
            if fixed.len() < RESPONSE_HEADER {
                return Err(Error::Protocol("truncated response header"));
            }
            if kind == 0 {
                return Err(server_error(message)?);
            }
            if kind != expected + 1 {
                return Err(Error::Protocol("unexpected response type"));
            }
            return Ok(message);
        }
    }

    fn update_members(&mut self, mut event: Message) -> Result<()> {
        let version = int(&event.initial.bytes, EVENT_HEADER)?;
        if self.member_version.is_some_and(|old| version <= old) {
            return Ok(());
        }
        event.marker(BEGIN)?;
        let mut members = Vec::new();
        while !event.peek(END) {
            if members.len() >= 1024 {
                return Err(Error::Limit("cluster members"));
            }
            event.marker(BEGIN)?; // MemberInfo
            event.value()?; // UUID and lite member flag
            event.marker(BEGIN)?; // Address
            let port = int(&event.value()?, 0)?;
            let host = event.string()?;
            event.skip_to_end()?; // Address
            event.skip_to_end()?; // Remaining MemberInfo fields
            if !(1..=65535).contains(&port)
                || host.is_empty()
                || host.len() > 253
                || !host.bytes().all(|ch| ch.is_ascii_alphanumeric() || b"._:%-".contains(&ch))
            {
                return Err(Error::Protocol("invalid member address"));
            }
            members.push(if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") });
        }
        event.marker(END)?;
        event.finish()?;
        self.member_version = Some(version);
        self.members = members;
        Ok(())
    }

    fn update_partitions(&mut self, mut event: Message) -> Result<()> {
        let version = int(&event.initial.bytes, EVENT_HEADER)?;
        if self.partition_version.is_some_and(|old| version <= old) {
            return Ok(());
        }
        event.marker(BEGIN)?;
        let mut lists = Vec::new();
        while !event.peek(END) {
            if lists.len() >= self.owners.len() {
                return Err(Error::Protocol("too many partition owners"));
            }
            lists.push(event.value()?);
        }
        event.marker(END)?;
        let members = event.value()?;
        event.finish()?;
        if members.len() != 17 * lists.len() {
            return Err(Error::Protocol("partition owner list length mismatch"));
        }
        let mut owners = vec![None; self.owners.len()];
        for (member, partitions) in members.as_chunks::<17>().0.iter().zip(lists) {
            let member = uuid(member)?.ok_or(Error::Protocol("null partition owner"))?;
            if partitions.len() % 4 != 0 || partitions.len() / 4 > owners.len() {
                return Err(Error::Protocol("invalid partition list size"));
            }
            for partition in partitions.as_chunks::<4>().0 {
                let id = int(partition, 0)? as usize;
                let owner = owners.get_mut(id).ok_or(Error::Protocol("invalid partition id"))?;
                if owner.replace(member).is_some() {
                    return Err(Error::Protocol("duplicate partition owner"));
                }
            }
        }
        self.partition_version = Some(version);
        self.owners = owners;
        Ok(())
    }
}

impl KeyCursor {
    fn advance(&mut self, mut response: Message) -> Result<()> {
        let encoded = response.value()?;
        if encoded.len() % 8 != 0 || encoded.len() / 8 > MAX_POINTERS {
            return Err(Error::Protocol("invalid iteration pointers"));
        }
        let pointers = encoded
            .as_chunks::<8>()
            .0
            .iter()
            .map(|pair| Ok((int(pair, 0)?, int(pair, 4)?)))
            .collect::<Result<Vec<_>>>()?;
        if pointers == self.pointers {
            return Err(Error::Protocol("key cursor did not advance"));
        }
        response.marker(BEGIN)?;
        let mut keys = VecDeque::new();
        while !response.peek(END) {
            keys.push_back(Data::from_bytes(response.value()?)?);
        }
        response.marker(END)?;
        response.finish()?;
        if pointers.is_empty() && !keys.is_empty() {
            return Err(Error::Protocol("key batch missing iteration pointers"));
        }
        if pointers.last().is_none_or(|&(index, _)| index < 0) {
            self.partition += 1;
            self.pointers = vec![INITIAL_POINTER];
        } else {
            self.pointers = pointers;
        }
        self.pending = keys;
        Ok(())
    }
}

fn uuid(bytes: &[u8]) -> Result<Option<MemberId>> {
    match field::<1>(bytes, 0)?[0] {
        0 => Ok(Some(field(bytes, 1)?)),
        1 => Ok(None),
        _ => Err(Error::Protocol("invalid nullable UUID")),
    }
}

fn ttl_bytes(ttl: Duration) -> Result<[u8; 8]> {
    let millis = ttl.as_millis() + u128::from(!ttl.subsec_nanos().is_multiple_of(1_000_000));
    let millis = i64::try_from(millis).map_err(|_| Error::InvalidInput("TTL exceeds i64 milliseconds"))?;
    Ok(millis.to_le_bytes())
}

fn bool_response(response: Message) -> Result<bool> {
    let result = boolean(field::<1>(&response.initial.bytes, RESPONSE_HEADER)?[0])?;
    response.finish()?;
    Ok(result)
}

fn boolean(byte: u8) -> Result<bool> {
    match byte {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(Error::Protocol("invalid boolean field")),
    }
}

fn entry_revision(fixed: &[u8], initial: &[u8]) -> Result<EntryRevision> {
    let created = long(fixed, 8)?;
    let expiration = long(fixed, 16)?;
    let updated = long(fixed, 48)?;
    let version = long(fixed, 56)?;
    let ttl = long(fixed, 64)?;
    // Older SimpleEntryView codecs supply max-idle in the response's initial frame.
    let idle = long(fixed, 72).or_else(|_| long(initial, RESPONSE_HEADER))?;
    let expiry = if ttl <= 0 || ttl == i64::MAX {
        None
    } else if idle <= 0 || idle == i64::MAX {
        Some(expiration.max(0) as u64)
    } else {
        // The entry view reports the earlier TTL and idle deadlines as expiration.
        let ttl_base = if updated > 0 { updated } else { created };
        Some(ttl_base.saturating_add(ttl).max(0) as u64)
    };
    Ok(EntryRevision { created, updated, version, expiry })
}

fn is_write(kind: i32) -> bool {
    matches!(
        kind,
        CREATE_PROXY
            | DESTROY_PROXY
            | MAP_DELETE
            | MAP_SET
            | MAP_SET_TTL
            | MAP_PUT_IF_ABSENT
            | MAP_REPLACE_IF_SAME
            | MAP_REMOVE_IF_SAME
            | MAP_TRY_LOCK
            | MAP_UNLOCK
    )
}

fn server_error(mut message: Message) -> Result<Error> {
    message.marker(BEGIN)?;
    let mut causes = Vec::new();
    while !message.peek(END) {
        message.marker(BEGIN)?;
        let code = int(&message.value()?, 0)?;
        let class = message.string()?;
        let detail = if message.peek(NULL) {
            message.marker(NULL)?;
            None
        } else {
            Some(message.string()?)
        };
        message.skip_to_end()?; // Stack trace and optional future fields.
        causes.push(ServerCause { code, class, message: detail });
    }
    message.marker(END)?;
    message.finish()?;
    if causes.is_empty() {
        return Err(Error::Protocol("empty server error"));
    }
    Ok(Error::Server(causes))
}

#[cfg(test)]
#[path = "tests/client.rs"]
mod tests;
