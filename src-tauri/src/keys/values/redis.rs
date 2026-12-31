use std::collections::HashSet;

use base64::{Engine, engine::general_purpose::STANDARD};

use super::resp::{self, CancelSocket, Connection, Failure, Reply, ServerCode};
use super::{
    COLLECTION_LIMIT, Cell, ITEM_LIMIT, KeyMetadata, PREVIEW, Page, ROW_LIMIT, SINGLE_LIMIT, Selection, Single, Status,
    Ttl, invalid,
};
use crate::error::Result;
use crate::servers;
use crate::storage::ConnectionFields;

const PAGE_ITEMS: u64 = 64;

pub(crate) struct Reader {
    state: Option<State>,
    cancel: CancelSocket,
}

struct State {
    selection: Selection,
    profile: ConnectionFields,
    password: Option<String>,
    connection: Option<Connection>,
    kind: Option<String>,
    cursor: u64,
    offset: u64,
    stream_id: Option<Vec<u8>>,
    seen: HashSet<Identity>,
    bytes: usize,
    count: usize,
}

#[derive(PartialEq, Eq, Hash)]
enum Identity {
    Bytes(Vec<u8>),
    Discarded([u8; 32]),
}

impl Identity {
    fn retained_size(&self) -> usize {
        match self {
            Self::Bytes(bytes) => bytes.len(),
            Self::Discarded(digest) => digest.len(),
        }
    }
}

impl Reader {
    pub(super) fn new(profile: ConnectionFields, selection: Selection, password: Option<String>) -> Self {
        Self {
            state: Some(State {
                profile,
                selection,
                password,
                connection: None,
                kind: None,
                cursor: 0,
                offset: 0,
                stream_id: None,
                seen: HashSet::new(),
                bytes: 0,
                count: 0,
            }),
            cancel: CancelSocket::default(),
        }
    }

    pub(super) async fn page(&mut self) -> Result<Page> {
        let mut state = self.state.take().ok_or_else(invalid)?;
        let factory = self.cancel.factory();
        let (state, page) = tokio::task::spawn_blocking(move || {
            let page = (|| {
                let mut socket = if let Some(socket) = state.connection.take() {
                    socket
                } else {
                    factory.connect(&state.profile, state.password.take().as_deref())?
                };
                let page = state.page(&mut socket)?;
                if page.has_more {
                    state.connection = Some(socket);
                }
                Ok(page)
            })();
            (state, page)
        })
        .await
        .map_err(|_| servers::dropped())?;
        self.state = Some(state);
        page
    }
}

impl State {
    fn page(&mut self, socket: &mut Connection) -> Result<Page> {
        let key = &self.selection.key;
        let kind = key_type(socket, key)?;
        if kind == "none" {
            return Ok(Page::missing());
        }
        let Reply::Int(ttl) = socket.query(redis::cmd("PTTL").arg(key), 64)? else {
            return Err(invalid());
        };
        if ttl == -2 {
            return Ok(Page::missing());
        }
        let metadata = KeyMetadata {
            kind: kind.clone(),
            ttl: Ttl::milliseconds(ttl),
            size: None,
            size_kind: "memory",
            exists: true,
        };
        let mut page =
            Page::ready(metadata).check_type(self.kind.as_deref().or(self.selection.expected_type.as_deref()));
        if !page.can_read() {
            return Ok(page);
        }
        let opening = self.kind.is_none();
        self.kind = Some(kind.clone());

        let cardinality = match kind.as_str() {
            "string" => "STRLEN",
            "hash" => "HLEN",
            "list" => "LLEN",
            "set" => "SCARD",
            "zset" => "ZCARD",
            "stream" => "XLEN",
            _ => {
                page.status = Status::Unsupported;
                page.metadata.as_mut().unwrap().size = memory_usage(socket, key)?;
                return Ok(page);
            }
        };
        let size = match socket.query(redis::cmd(cardinality).arg(key), 64) {
            Ok(reply) => reply.nonnegative()?,
            Err(Failure::Server(ServerCode::WrongType)) => return self.changed(socket),
            Err(error) => return Err(error.into()),
        };
        let read = if kind == "string" {
            let metadata = page.metadata.as_mut().unwrap();
            metadata.size = Some(size);
            metadata.size_kind = "value";
            let limit = if self.selection.full { SINGLE_LIMIT } else { PREVIEW };
            // GETRANGE also protects against a concurrent replacement with a larger string.
            let end = (size as usize).min(limit).saturating_sub(1);
            match socket.query(redis::cmd("GETRANGE").arg(key).arg(0).arg(end), resp::STRING_BULK) {
                Ok(reply) => {
                    let bytes = reply.bytes()?;
                    let mut single = Single::new(&bytes);
                    let current_size = if bytes.len() == end.saturating_add(1) && size <= limit as u64 {
                        match socket.query(redis::cmd("STRLEN").arg(key), 64) {
                            Ok(reply) => reply.nonnegative()?,
                            Err(Failure::Server(ServerCode::WrongType)) => return self.changed(socket),
                            Err(error) => return Err(error.into()),
                        }
                    } else {
                        size
                    };
                    page.metadata.as_mut().unwrap().size = Some(current_size);
                    single.truncated = current_size > bytes.len() as u64;
                    page.single = Some(single);
                    Ok(())
                }
                Err(error) => Err(error),
            }
        } else {
            if opening {
                page.metadata.as_mut().unwrap().size = memory_usage(socket, key)?;
            }
            page.total = Some(size);
            self.collection(socket, &kind, size, &mut page)
        };
        match read {
            Ok(()) => {
                if key_type(socket, &self.selection.key)? == kind {
                    Ok(page)
                } else {
                    self.changed(socket)
                }
            }
            Err(Failure::Server(ServerCode::WrongType)) => self.changed(socket),
            Err(Failure::Limit) => {
                page.capped = true;
                page.has_more = false;
                Ok(page)
            }
            Err(error) => Err(error.into()),
        }
    }

    fn changed(&self, socket: &mut Connection) -> Result<Page> {
        let kind = key_type(socket, &self.selection.key)?;
        if kind == "none" {
            return Ok(Page::missing());
        }
        Ok(Page::new(
            Status::Changed,
            Some(KeyMetadata { kind, ttl: Ttl::Unavailable, size: None, size_kind: "value", exists: true }),
        ))
    }

    fn collection(&mut self, socket: &mut Connection, kind: &str, total: u64, page: &mut Page) -> resp::Result<()> {
        let key = &self.selection.key;
        let response = match kind {
            "list" => {
                let mut command = redis::cmd("LRANGE");
                command.arg(key).arg(self.offset).arg(self.offset + PAGE_ITEMS - 1);
                socket.query(&command, resp::COLLECTION_BULK)?
            }
            "stream" => {
                let start = self.stream_id.as_ref().map_or_else(
                    || b"-".to_vec(),
                    |id| {
                        let mut exclusive = vec![b'('];
                        exclusive.extend_from_slice(id);
                        exclusive
                    },
                );
                socket.query(
                    redis::cmd("XRANGE").arg(key).arg(start).arg("+").arg("COUNT").arg(PAGE_ITEMS),
                    resp::COLLECTION_BULK,
                )?
            }
            _ => {
                let command = match kind {
                    "hash" => "HSCAN",
                    "set" => "SSCAN",
                    _ => "ZSCAN",
                };
                let scan = socket.query(
                    redis::cmd(command).arg(key).arg(self.cursor).arg("COUNT").arg(PAGE_ITEMS),
                    resp::COLLECTION_BULK,
                )?;
                let [cursor, rows]: [Reply; 2] = scan.array()?.try_into().map_err(|_| Failure::Invalid)?;
                let cursor = cursor.bytes()?;
                self.cursor =
                    std::str::from_utf8(&cursor).ok().and_then(|value| value.parse().ok()).ok_or(Failure::Invalid)?;
                rows
            }
        };
        let entries = response.array()?;
        let len = entries.len() as u64;
        match kind {
            "list" => {
                for item in entries {
                    let index = self.offset;
                    self.offset += 1;
                    self.add(page, None, vec![Cell::Text(index.to_string()), cell(item)?]);
                    if page.capped {
                        break;
                    }
                }
                page.has_more = len == PAGE_ITEMS && self.offset < total;
            }
            "stream" => {
                for entry in entries {
                    let [id, fields]: [Reply; 2] = entry.array()?.try_into().map_err(|_| Failure::Invalid)?;
                    let id = id.bytes()?;
                    let fields = stream_fields(fields)?;
                    self.stream_id = Some(id.clone());
                    self.add(page, None, vec![Cell::Bytes(STANDARD.encode(id)), fields]);
                    if page.capped {
                        break;
                    }
                }
                page.has_more = len == PAGE_ITEMS;
            }
            _ => {
                let mut entries = entries.into_iter();
                while let Some(member) = entries.next() {
                    let identity = match &member {
                        Reply::Bytes(bytes) => Some(Identity::Bytes(bytes.clone())),
                        Reply::Omitted { digest, .. } => Some(Identity::Discarded(*digest)),
                        _ => None,
                    };
                    let mut cells = vec![cell(member)?];
                    if kind != "set" {
                        let value = entries.next().ok_or(Failure::Invalid)?;
                        cells.push(if kind == "zset" {
                            Cell::Text(String::from_utf8(value.bytes()?).map_err(|_| Failure::Invalid)?)
                        } else {
                            cell(value)?
                        });
                    }
                    self.add(page, identity, cells);
                    if page.capped {
                        break;
                    }
                }
                page.has_more = self.cursor != 0;
            }
        }
        page.has_more &= !page.capped;
        Ok(())
    }

    fn add(&mut self, page: &mut Page, identity: Option<Identity>, mut cells: Vec<Cell>) {
        if identity.as_ref().is_some_and(|bytes| self.seen.contains(bytes)) {
            return;
        }
        let mut row_bytes = 0;
        for cell in &mut cells {
            let bytes = payload_size(cell);
            if bytes > ROW_LIMIT - row_bytes {
                *cell = Cell::Omitted(bytes);
            } else {
                row_bytes += bytes;
            }
        }
        if cells.iter().any(|cell| matches!(cell, Cell::Omitted(_))) {
            page.omitted += 1;
        }
        let cost =
            cells.iter().map(retained_size).sum::<usize>() + identity.as_ref().map_or(0, Identity::retained_size);
        if self.count >= ITEM_LIMIT || cost > COLLECTION_LIMIT - self.bytes {
            page.capped = true;
            return;
        }
        if let Some(identity) = identity {
            self.seen.insert(identity);
        }
        self.count += 1;
        self.bytes += cost;
        page.rows.push(cells);
        page.capped = self.count >= ITEM_LIMIT || self.bytes >= COLLECTION_LIMIT;
    }
}

// Base64 is the retained representation for row cells. Count its capacity
// conservatively alongside raw scan identities.
fn retained_size(cell: &Cell) -> usize {
    match cell {
        Cell::Bytes(bytes) | Cell::Text(bytes) => bytes.len(),
        Cell::Fields(fields) => fields.iter().map(|[field, value]| field.len() + value.len()).sum(),
        Cell::Omitted(_) => 0,
    }
}

fn payload_size(cell: &Cell) -> usize {
    fn decoded_size(base64: &str) -> usize {
        base64.len() / 4 * 3 - base64.bytes().rev().take_while(|&byte| byte == b'=').count()
    }
    match cell {
        Cell::Bytes(bytes) => decoded_size(bytes),
        Cell::Text(text) => text.len(),
        Cell::Fields(fields) => fields.iter().map(|[field, value]| decoded_size(field) + decoded_size(value)).sum(),
        Cell::Omitted(_) => 0,
    }
}

fn key_type(socket: &mut Connection, key: &[u8]) -> Result<String> {
    let bytes = socket.query(redis::cmd("TYPE").arg(key), 64)?.bytes()?;
    if bytes.len() <= 64 && bytes.iter().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(c)) {
        String::from_utf8(bytes).map_err(|_| invalid())
    } else {
        Ok("unknown".into())
    }
}

fn memory_usage(socket: &mut Connection, key: &[u8]) -> Result<Option<u64>> {
    match socket.query(redis::cmd("MEMORY").arg("USAGE").arg(key).arg("SAMPLES").arg(5), 64) {
        Ok(Reply::Nil) | Err(Failure::Server(_)) => Ok(None),
        Ok(reply) => Ok(Some(reply.nonnegative()?)),
        Err(error) => Err(error.into()),
    }
}

fn cell(reply: Reply) -> resp::Result<Cell> {
    match reply {
        Reply::Bytes(bytes) => Ok(Cell::Bytes(STANDARD.encode(bytes))),
        Reply::Omitted { size, .. } => Ok(Cell::Omitted(size)),
        _ => Err(Failure::Invalid),
    }
}

fn stream_fields(reply: Reply) -> resp::Result<Cell> {
    let mut items = reply.array()?.into_iter();
    let mut fields = Vec::new();
    let mut size = 0usize;
    let mut omitted = false;
    while let Some(field) = items.next() {
        let value = items.next().ok_or(Failure::Invalid)?;
        let bytes = |reply: &Reply| match reply {
            Reply::Bytes(bytes) => Ok(bytes.len()),
            Reply::Omitted { size, .. } => Ok(*size),
            _ => Err(Failure::Invalid),
        };
        size = size.saturating_add(bytes(&field)?).saturating_add(bytes(&value)?);
        omitted |= size > ROW_LIMIT || matches!(field, Reply::Omitted { .. }) || matches!(value, Reply::Omitted { .. });
        if !omitted {
            fields.push([STANDARD.encode(field.bytes()?), STANDARD.encode(value.bytes()?)]);
        }
    }
    Ok(if omitted { Cell::Omitted(size) } else { Cell::Fields(fields) })
}
