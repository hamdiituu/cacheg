//! Read-only value sessions. The supervisor drops the session on replacement or disconnect.
mod hazelcast_write;
pub(crate) mod preview;
mod redis;
pub(crate) mod resp;
pub(crate) mod write;

use std::future::Future;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

use super::{KeyMetadata, MAX_KEY_BYTES, Scope, Ttl, hazelcast_error, memcached, paged::PagedRead};
use crate::error::{AppError, Category, Result};
use crate::hazelcast;
use crate::storage::ConnectionFields;

pub(crate) const PREVIEW: usize = 64 * 1024;
pub(crate) const SINGLE_LIMIT: usize = 2 * 1024 * 1024;
const ITEM_LIMIT: usize = 10_000;
const COLLECTION_LIMIT: usize = 8 * 1024 * 1024;
const ROW_LIMIT: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    scope: Scope,
    name: String,
    full: bool,
    expected_type: Option<String>,
}

#[derive(Clone)]
pub(crate) struct Selection {
    scope: Scope,
    key: Vec<u8>,
    full: bool,
    expected_type: Option<String>,
}

impl Input {
    pub(crate) fn validate(self, fields: &ConnectionFields) -> Result<Selection> {
        self.scope.validate(fields)?;
        let key = STANDARD.decode(self.name).map_err(|_| AppError::validation("Invalid key bytes."))?;
        if key.len() > MAX_KEY_BYTES {
            return Err(AppError::validation("The key exceeds 16 MiB of name bytes."));
        }
        Ok(Selection { scope: self.scope, key, full: self.full, expected_type: self.expected_type })
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Ready,
    Changed,
    Missing,
    Unsupported,
    Large,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    status: Status,
    metadata: Option<KeyMetadata>,
    single: Option<Single>,
    rows: Vec<Vec<Cell>>,
    total: Option<u64>,
    pub(crate) has_more: bool,
    capped: bool,
    omitted: usize,
    writable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    write_blocked: Option<&'static str>,
}

impl Page {
    fn new(status: Status, metadata: Option<KeyMetadata>) -> Self {
        Self {
            status,
            metadata,
            single: None,
            rows: Vec::new(),
            total: None,
            has_more: false,
            capped: false,
            omitted: 0,
            writable: false,
            write_blocked: None,
        }
    }

    fn ready(metadata: KeyMetadata) -> Self {
        Self::new(Status::Ready, Some(metadata))
    }

    fn missing() -> Self {
        Self::new(Status::Missing, None)
    }

    fn check_type(mut self, expected: Option<&str>) -> Self {
        if let Some(info) = &self.metadata
            && expected.is_some_and(|kind| info.kind != kind)
        {
            self.status = Status::Changed;
        }
        self
    }

    fn can_read(&self) -> bool {
        matches!(self.status, Status::Ready)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Single {
    bytes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    decoded: Option<String>,
    raw_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    type_id: Option<i32>,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    flags: Option<String>,
}

impl Single {
    fn new(bytes: &[u8]) -> Self {
        Self {
            bytes: STANDARD.encode(bytes),
            decoded: None,
            raw_only: false,
            type_id: None,
            truncated: false,
            flags: None,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub(crate) enum Cell {
    Bytes(String),
    Text(String),
    Fields(Vec<[String; 2]>),
    Omitted(usize),
}

pub(crate) type Handle = PagedRead<Page>;

pub(crate) enum Reader {
    Redis(Box<redis::Reader>),
    Memcached { address: String, selection: Selection, snapshot: write::Snapshot, editable: bool },
    Hazelcast { address: String, cluster: String, selection: Selection, snapshot: write::Snapshot, editable: bool },
}

impl Reader {
    pub(crate) async fn open(
        mut fields: ConnectionFields,
        address: String,
        selection: Selection,
        snapshot: write::Snapshot,
        password: impl Future<Output = Result<Option<String>>>,
    ) -> Result<Self> {
        let editable = !fields.read_only;
        Ok(match &selection.scope {
            Scope::Redis { database } => {
                fields.database = *database;
                Self::Redis(Box::new(redis::Reader::new(fields, selection, password.await?, snapshot)))
            }
            Scope::Memcached => Self::Memcached { address, selection, snapshot, editable },
            Scope::Hazelcast { .. } => {
                Self::Hazelcast { address, cluster: fields.cluster_name, selection, snapshot, editable }
            }
        })
    }

    pub(crate) async fn page(&mut self) -> Result<Page> {
        match self {
            Self::Redis(reader) => reader.page().await,
            Self::Memcached { address, selection, snapshot, editable } => {
                let limit = if selection.full { SINGLE_LIMIT } else { PREVIEW };
                let item = memcached::read_value(address, &selection.key, limit, true).await?;
                let Some(item) = item else { return Ok(Page::missing()) };
                let mut page = Page::ready(item.metadata.clone()).check_type(selection.expected_type.as_deref());
                if page.can_read() {
                    if let Some(bytes) = &item.bytes {
                        let mut single = Single::new(bytes);
                        single.flags = Some(item.flags.to_string());
                        page.single = Some(single);
                    } else {
                        page.status = Status::Large;
                        // The flags also apply when the body was intentionally left unread.
                        let mut single = Single::new(&[]);
                        single.flags = Some(item.flags.to_string());
                        page.single = Some(single);
                    }
                }
                if *editable && page.can_read() && item.bytes.is_some() && item.cas.is_some() {
                    page.writable = true;
                    write::save_guard(snapshot, write::Guard::Memcached { key: selection.key.clone(), item });
                } else if *editable && page.can_read() && item.cas.is_none() {
                    page.write_blocked = Some("This Memcached server did not supply a CAS token.");
                }
                Ok(page)
            }
            Self::Hazelcast { address, cluster, selection, snapshot, editable } => {
                hazelcast_value(address, cluster, selection, snapshot, *editable).await
            }
        }
    }
}

async fn hazelcast_value(
    address: &str,
    cluster: &str,
    selection: &Selection,
    snapshot: &write::Snapshot,
    editable: bool,
) -> Result<Page> {
    let Scope::Hazelcast { map } = &selection.scope else { return Err(invalid()) };
    let key = hazelcast::Data::from_bytes(selection.key.clone())
        .map_err(|_| AppError::validation("Invalid Hazelcast key bytes."))?;
    let mut client = hazelcast::Client::connect(address, cluster).await.map_err(hazelcast_error)?;
    client.disable_read_retries();
    let limit = if selection.full { SINGLE_LIMIT } else { PREVIEW };
    let entry = client.entry_view_with_limit(map, &key, limit).await.map_err(hazelcast_error)?;
    let Some(entry) = entry else { return Ok(Page::missing()) };
    let metadata = KeyMetadata {
        kind: entry.kind.clone(),
        ttl: entry.expiry.map_or(Ttl::Persistent, Ttl::at),
        size: Some(entry.size as u64),
        size_kind: "serialized value",
        exists: true,
    };
    let mut page = Page::ready(metadata).check_type(selection.expected_type.as_deref());
    if page.can_read() {
        if let Some(value) = &entry.value {
            page.single = Some(decode_hazelcast(value));
            if editable && value.value_text().is_some() && value.data_type() != "Character" {
                page.writable = true;
                write::save_guard(snapshot, write::Guard::Hazelcast { selection: selection.clone(), entry });
            }
        } else {
            page.status = Status::Large;
        }
    }
    Ok(page)
}

fn decode_hazelcast(data: &hazelcast::Data) -> Single {
    let mut single = Single::new(data.as_bytes());
    single.decoded = data.value_text();
    single.raw_only = single.decoded.is_none();
    single.type_id = single.raw_only.then(|| data.type_id());
    single
}

fn invalid() -> AppError {
    AppError::new(Category::ListingRefused, "The server did not return a readable value.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hazelcast_keeps_heap_data_alongside_decoded_text() {
        let long = hazelcast::Value::I64(i64::MAX).encode().unwrap();
        let value = decode_hazelcast(&long);
        assert_eq!(value.decoded.as_deref(), Some("9223372036854775807"));
        assert_eq!(STANDARD.decode(value.bytes).unwrap(), long.as_bytes());
        let raw = hazelcast::Data::from_bytes(vec![0, 0, 0, 0, 0, 0, 0, 1, 255]).unwrap();
        assert!(decode_hazelcast(&raw).raw_only);
    }
}
