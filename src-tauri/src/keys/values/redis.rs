use std::{collections::HashSet, sync::Arc};

use super::write::{self, Action, Expiry, Input, Kind};

use base64::{Engine, engine::general_purpose::STANDARD};

use super::resp::{self, CancelSocket, Connection, Failure, Reply, ServerCode};
use super::{
    COLLECTION_LIMIT, Cell, ITEM_LIMIT, KeyMetadata, PREVIEW, Page, ROW_LIMIT, SINGLE_LIMIT, Selection, Single, Status,
    Ttl, invalid,
};
use crate::error::{AppError, Result};
use crate::servers;
use crate::storage::ConnectionFields;

const PAGE_ITEMS: u64 = 64;
const WRITE_ITEMS: usize = 200;
/// The type name that Redis 8 and the JSON module report for a document.
pub(super) const JSON: &str = "ReJSON-RL";

pub(crate) struct Reader {
    state: Option<State>,
    cancel: Arc<CancelSocket>,
    snapshot: write::Snapshot,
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
    watched: bool,
    editable_rows: Vec<Vec<Cell>>,
    omitted: bool,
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
    pub(super) fn new(
        profile: ConnectionFields,
        selection: Selection,
        password: Option<String>,
        snapshot: write::Snapshot,
    ) -> Self {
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
                watched: false,
                editable_rows: Vec::new(),
                omitted: false,
            }),
            cancel: Arc::default(),
            snapshot,
        }
    }

    pub(super) async fn page(&mut self) -> Result<Page> {
        let mut state = self.state.take().ok_or_else(invalid)?;
        let factory = self.cancel.factory();
        let cancel = Arc::downgrade(&self.cancel);
        let snapshot = self.snapshot.clone();
        let (state, page) = tokio::task::spawn_blocking(move || {
            let page = (|| {
                let mut socket = if let Some(socket) = state.connection.take() {
                    socket
                } else {
                    let mut socket = factory.connect(&state.profile, state.password.take().as_deref())?;
                    if !state.profile.read_only {
                        state.watched = match socket.query(redis::cmd("WATCH").arg(&state.selection.key), 64) {
                            Ok(Reply::Bytes(reply)) => reply == b"OK",
                            Err(Failure::Server(_)) => false,
                            Err(error) => return Err(error.into()),
                            _ => false,
                        };
                    }
                    socket
                };
                let mut page = state.page(&mut socket)?;
                if !state.profile.read_only && !state.watched && page.can_read() {
                    page.write_blocked = Some("Editing requires permission to watch this key (WATCH).");
                }
                state.omitted |= page.omitted > 0 || page.capped;
                if state.watched && !state.omitted && page.can_read() {
                    state.editable_rows.extend(page.rows.iter().cloned());
                    if !page.has_more
                        && page.single.as_ref().is_none_or(|value| !value.truncated)
                        && let Some(cancel) = cancel.upgrade()
                    {
                        let kind = page.metadata.as_ref().unwrap().kind.clone();
                        let single = page.single.as_ref().map(|value| value.bytes.clone());
                        write::save_guard(
                            &snapshot,
                            write::Guard::Redis(Box::new(Guard {
                                key: state.selection.key.clone(),
                                kind,
                                single,
                                rows: std::mem::take(&mut state.editable_rows),
                                socket,
                                _cancel: cancel,
                            })),
                        );
                        page.writable = true;
                        return Ok(page);
                    }
                }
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
            ttl: absolute_ttl(socket, key, ttl)?,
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

        if kind == JSON {
            return self.document(socket, page);
        }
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

    fn document(&self, socket: &mut Connection, mut page: Page) -> Result<Page> {
        // The server can only serialize a whole document, so its size is known afterwards.
        let reply = match socket.query(redis::cmd("JSON.GET").arg(&self.selection.key), resp::STRING_BULK) {
            Ok(reply) => reply,
            Err(Failure::Server(ServerCode::WrongType)) => return self.changed(socket),
            Err(error) => return Err(error.into()),
        };
        let (size, single) = match reply {
            Reply::Bytes(bytes) => {
                let shown = if self.selection.full { bytes.len() } else { bytes.len().min(PREVIEW) };
                let mut single = Single::new(&bytes[..shown]);
                single.truncated = shown < bytes.len();
                (bytes.len(), Some(single))
            }
            Reply::Omitted { size, .. } => (size, None),
            Reply::Nil => return self.changed(socket),
            _ => return Err(invalid()),
        };
        let metadata = page.metadata.as_mut().unwrap();
        metadata.size = Some(size as u64);
        metadata.size_kind = "value";
        if single.is_none() {
            page.status = Status::Large;
        }
        page.single = single;
        if key_type(socket, &self.selection.key)? == JSON { Ok(page) } else { self.changed(socket) }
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

pub(super) fn cell(reply: Reply) -> resp::Result<Cell> {
    match reply {
        Reply::Bytes(bytes) => Ok(Cell::Bytes(STANDARD.encode(bytes))),
        Reply::Omitted { size, .. } => Ok(Cell::Omitted(size)),
        _ => Err(Failure::Invalid),
    }
}

pub(super) fn stream_fields(reply: Reply) -> resp::Result<Cell> {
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

fn absolute_ttl(socket: &mut Connection, key: &[u8], ttl: i64) -> Result<Ttl> {
    if ttl < 0 {
        return Ok(Ttl::milliseconds(ttl));
    }
    match socket.query(redis::cmd("PEXPIRETIME").arg(key), 64) {
        Ok(Reply::Int(ms @ 0..)) => Ok(Ttl::at(ms as u64)),
        Ok(Reply::Int(ms)) => Ok(Ttl::milliseconds(ms)),
        Err(Failure::Server(_)) => {
            let Ttl::ExpiresAt(ms) = Ttl::milliseconds(ttl) else { return Err(invalid()) };
            Ok(Ttl::EstimatedAt(ms))
        }
        Err(error) => Err(error.into()),
        _ => Err(invalid()),
    }
}

pub(crate) struct Guard {
    pub(super) key: Vec<u8>,
    kind: String,
    single: Option<String>,
    rows: Vec<Vec<Cell>>,
    socket: Connection,
    _cancel: Arc<CancelSocket>,
}

pub(super) async fn create(
    mut profile: ConnectionFields,
    selection: Selection,
    input: Input,
    password: Option<String>,
) -> Result<()> {
    let super::super::Scope::Redis { database } = selection.scope else { return Err(write::invalid()) };
    profile.database = database;
    tokio::task::spawn_blocking(move || {
        let kind = input.kind.redis_name().ok_or_else(write::invalid)?;
        let ttl = redis_expiry(input.ttl.as_deref())?;
        let (member, value, score) = operands(&input, None)?;
        let items = items(&input)?;
        let cancel = CancelSocket::default();
        let mut socket = cancel.factory().connect(&profile, password.as_deref())?;
        let mut command = command(&selection.key, "create", kind);
        command.arg(member).arg(value).arg(score).arg(ttl).arg("").arg("").arg("").arg(items);
        write_result(socket.query(&command, 128))
    })
    .await
    .map_err(|_| write::unknown())?
}

pub(super) async fn write(mut guard: Guard, input: Input) -> Result<()> {
    tokio::task::spawn_blocking(move || guard.write(input)).await.map_err(|_| write::unknown())?
}

impl Guard {
    fn write(&mut self, input: Input) -> Result<()> {
        let operation = match input.action {
            Action::Create => return Err(write::invalid()),
            Action::Save => "save",
            Action::AddItem => "add",
            Action::SaveItem => "edit",
            Action::DeleteItem => "remove",
            Action::Delete => "delete",
            Action::Ttl => "ttl",
        };
        if input.kind.redis_name() != Some(&self.kind) {
            return Err(write::invalid());
        }
        let target = if matches!(input.action, Action::SaveItem | Action::DeleteItem) {
            let id = input.target()?.parse::<usize>().map_err(|_| write::invalid())?;
            Some(self.rows.get(id).ok_or_else(write::conflict)?.as_slice())
        } else {
            None
        };
        let old = if input.action == Action::Save {
            Some(decode(self.single.as_deref().ok_or_else(write::invalid)?)?)
        } else if input.action == Action::SaveItem {
            Some(cell_bytes(
                target
                    .and_then(|cells| cells.get(usize::from(matches!(input.kind, Kind::Hash | Kind::List))))
                    .ok_or_else(write::invalid)?,
            )?)
        } else {
            None
        };
        let (member, value, score) = operands(&input, old.as_deref())?;
        let identity = target.map(|row| cell_bytes(&row[0])).transpose()?.unwrap_or_default();
        let expected = target.and_then(|row| row.get(1)).map(cell_bytes).transpose()?.unwrap_or_default();
        let ttl = redis_expiry(input.ttl.as_deref())?;
        let items = items(&input)?;
        let mut command = command(&self.key, operation, &self.kind);
        command
            .arg(member)
            .arg(value)
            .arg(score)
            .arg(ttl)
            .arg(identity)
            .arg(expected)
            .arg(uuid::Uuid::new_v4().as_bytes().as_slice())
            .arg(items);
        if input.action == Action::AddItem && input.kind == Kind::Stream {
            // An append never overwrites, and a busy stream would always conflict.
            self.socket.query(&redis::cmd("UNWATCH"), 64).map_err(write::redis_failure)?;
        }
        self.socket.query(&redis::cmd("MULTI"), 64).map_err(write::redis_failure)?;
        self.socket.query(&command, 64).map_err(write::redis_failure)?;
        let result = self.socket.query(&redis::cmd("EXEC"), 128);
        match result {
            Ok(Reply::Array(mut replies)) if replies.len() == 1 => write_result(Ok(replies.remove(0))),
            Ok(Reply::Nil) => Err(write::conflict()),
            result => write_result(result),
        }
    }
}

fn decode(encoded: &str) -> Result<Vec<u8>> {
    STANDARD.decode(encoded).map_err(|_| write::invalid())
}

fn cell_bytes(cell: &Cell) -> Result<Vec<u8>> {
    match cell {
        Cell::Bytes(bytes) => decode(bytes),
        Cell::Text(text) => Ok(text.as_bytes().to_vec()),
        _ => Err(write::invalid()),
    }
}

fn operands<'a>(input: &'a Input, old: Option<&[u8]>) -> Result<(Vec<u8>, Vec<u8>, &'a str)> {
    let mut member = Vec::new();
    let mut value = Vec::new();
    let mut score = "";
    if input.items.is_none()
        && matches!(input.action, Action::Create | Action::Save | Action::AddItem | Action::SaveItem)
    {
        let limit = if input.kind.collection() { ROW_LIMIT } else { SINGLE_LIMIT };
        let bytes = |encoded: &write::Encoded| match old {
            Some(old) => encoded.for_old(old, limit),
            None => encoded.bytes(limit),
        };
        match input.kind {
            Kind::Hash => {
                if input.action != Action::SaveItem {
                    member = input.member()?.bytes(limit)?;
                }
                value = bytes(input.value()?)?;
            }
            Kind::Set | Kind::Zset => {
                member = bytes(input.member()?)?;
                if input.kind == Kind::Zset {
                    score = input.score()?;
                }
            }
            Kind::String | Kind::List => value = bytes(input.value()?)?,
            Kind::Json => {
                let encoded = input.value()?;
                value = encoded.bytes(limit)?;
                encoded.check_json()?;
            }
            _ => return Err(write::invalid()),
        }
        if member.len() + value.len() > limit {
            return Err(write::too_large());
        }
    }
    Ok((member, value, score))
}

/// Flattens items to the triplets that the script reads.
fn items(input: &Input) -> Result<Vec<Vec<u8>>> {
    let creating = input.action == Action::Create;
    let stream = input.kind == Kind::Stream;
    let Some(items) = &input.items else {
        let needed = stream && (creating || input.action == Action::AddItem);
        return if needed { Err(write::invalid()) } else { Ok(Vec::new()) };
    };
    let accepted =
        if stream { creating || input.action == Action::AddItem } else { creating && input.kind.collection() };
    if !accepted || items.is_empty() {
        return Err(write::invalid());
    }
    if items.len() > WRITE_ITEMS {
        return Err(AppError::validation("One write can contain up to 200 items or stream fields."));
    }
    let mut seen = HashSet::new();
    let mut total = 0;
    let mut ids = Vec::new();
    let mut arguments = Vec::with_capacity(items.len() * 3);
    for item in items {
        let bytes = |value: &Option<write::Encoded>| value.as_ref().ok_or_else(write::invalid)?.bytes(ROW_LIMIT);
        let first = if input.kind == Kind::List { Vec::new() } else { bytes(&item.member)? };
        let second = match input.kind {
            Kind::Set => Vec::new(),
            Kind::Zset => write::valid_score(item.score.as_deref())?.as_bytes().to_vec(),
            _ => bytes(&item.value)?,
        };
        let size = first.len() + second.len();
        total += size;
        if size > ROW_LIMIT || total > SINGLE_LIMIT {
            return Err(write::too_large());
        }
        if !matches!(input.kind, Kind::List | Kind::Stream) && !seen.insert(first.clone()) {
            return Err(AppError::validation("Each field or member must be different."));
        }
        let id = match item.id.as_deref() {
            Some(id) if stream => {
                ids.push(stream_id(id)?);
                ids.last().unwrap().map_or("*".into(), |(ms, seq)| format!("{ms}-{seq}"))
            }
            Some(_) => return Err(write::invalid()),
            None => String::new(),
        };
        arguments.extend([first, second, id.into_bytes()]);
    }
    if stream {
        if items[0].id.is_none() || !creating && ids.len() != 1 {
            return Err(write::invalid());
        }
        // The entries land together only if the server cannot refuse a later ID.
        let automatic = ids.iter().all(Option::is_none);
        if !automatic && (ids.iter().any(Option::is_none) || !ids.is_sorted_by(|a, b| a < b)) {
            return Err(AppError::validation("Give every entry an increasing ID, or leave all of them automatic."));
        }
    }
    Ok(arguments)
}

fn stream_id(id: &str) -> Result<Option<(u64, u64)>> {
    if id == "*" {
        return Ok(None);
    }
    let number =
        |text: &str| text.bytes().all(|byte| byte.is_ascii_digit()).then(|| text.parse::<u64>().ok()).flatten();
    let (ms, seq) = id.split_once('-').unwrap_or((id, "0"));
    number(ms)
        .zip(number(seq))
        .filter(|id| *id != (0, 0))
        .map(Some)
        .ok_or_else(|| AppError::validation("Enter a stream ID such as 1767225600000-0, or leave it automatic."))
}

fn redis_expiry(ttl: Option<&str>) -> Result<u64> {
    match ttl.map(|ttl| write::expiry(Some(ttl), false)).transpose()? {
        None | Some(Expiry::Remove) => Ok(0),
        Some(Expiry::After(duration)) => Ok(duration),
    }
}

fn command(key: &[u8], operation: &str, kind: &str) -> redis::Cmd {
    let mut command = redis::cmd("EVAL");
    command.arg(include_str!("write.lua")).arg(1).arg(key).arg(operation).arg(kind);
    command
}

fn write_result(result: resp::Result<Reply>) -> Result<()> {
    match result {
        Ok(Reply::Int(1)) => Ok(()),
        Ok(Reply::Int(0)) => Err(write::conflict()),
        Ok(Reply::Int(-1)) => Err(crate::error::AppError::new(
            crate::error::Category::PermissionDenied,
            "Redis or Valkey denied permission for this write.",
        )),
        Ok(Reply::Int(-2)) => Err(crate::error::AppError::validation(
            "This server cannot preserve the hash field expiry with HSETEX KEEPTTL.",
        )),
        Ok(Reply::Int(-3)) => Err(AppError::validation("The entry ID must be greater than the last ID in the stream.")),
        Ok(Reply::Error(code)) | Err(Failure::Server(code)) => Err(write::redis_failure(Failure::Server(code))),
        _ => Err(write::unknown()),
    }
}
