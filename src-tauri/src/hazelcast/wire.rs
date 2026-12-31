use std::collections::HashMap;
use std::vec::IntoIter;

use tokio::io::{AsyncRead, AsyncReadExt};

use super::{Error, Result};

const HEADER: usize = 6;
pub(crate) const MAX_FRAME_PAYLOAD: usize = 4 * 1024 * 1024 - HEADER;
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
const MAX_FRAMES: usize = 16_384;
const MAX_PARTIAL_MESSAGES: usize = 4;
const BEGIN_FRAGMENT: u16 = 1 << 15;
const END_FRAGMENT: u16 = 1 << 14;
const WHOLE: u16 = BEGIN_FRAGMENT | END_FRAGMENT;
const FINAL: u16 = 1 << 13;
pub(crate) const BEGIN: u16 = 1 << 12;
pub(crate) const END: u16 = 1 << 11;
pub(crate) const NULL: u16 = 1 << 10;
pub(crate) const EVENT: u16 = 1 << 9;
pub(crate) const BACKUP_EVENT: u16 = 1 << 7;
const STRUCTURE: u16 = BEGIN | END | NULL;
pub(crate) const RESPONSE_HEADER: usize = 13;
pub(crate) const EVENT_HEADER: usize = 16;

pub(crate) fn field<const N: usize>(bytes: &[u8], offset: usize) -> Result<[u8; N]> {
    bytes
        .get(offset..offset.saturating_add(N))
        .and_then(|slice| slice.try_into().ok())
        .ok_or(Error::Protocol("truncated fixed field"))
}

pub(crate) fn int(bytes: &[u8], offset: usize) -> Result<i32> {
    Ok(i32::from_le_bytes(field(bytes, offset)?))
}

pub(crate) fn long(bytes: &[u8], offset: usize) -> Result<i64> {
    Ok(i64::from_le_bytes(field(bytes, offset)?))
}

pub(crate) fn text(bytes: Vec<u8>) -> Result<String> {
    String::from_utf8(bytes).map_err(|_| Error::Protocol("invalid frame UTF-8"))
}

pub(crate) struct Request {
    kind: i32,
    partition: i32,
    fixed: Vec<u8>,
}

impl Request {
    pub(crate) fn new(kind: i32, partition: i32, fixed: Vec<u8>) -> Self {
        Self { kind, partition, fixed }
    }

    pub(crate) fn encode(&self, correlation: i64, fields: &[(u16, &[u8])]) -> Result<Vec<u8>> {
        let mut initial = Vec::from(self.kind.to_le_bytes());
        initial.extend(correlation.to_le_bytes());
        initial.extend(self.partition.to_le_bytes());
        initial.extend(&self.fixed);
        let mut output = Vec::new();
        let frames = std::iter::once((WHOLE, initial.as_slice())).chain(fields.iter().copied());
        for (index, (flags, payload)) in frames.enumerate() {
            let size = bounded_frame_size(HEADER.saturating_add(payload.len()))?;
            if output.len() + size + HEADER > MAX_MESSAGE {
                return Err(Error::Limit("request size"));
            }
            let flags = flags | if index == fields.len() { FINAL } else { 0 };
            output.extend(((size + HEADER) as u32).to_le_bytes());
            output.extend(flags.to_le_bytes());
            output.extend(payload);
        }
        Ok(output)
    }
}

fn bounded_frame_size(length: usize) -> Result<usize> {
    let size = length.checked_sub(HEADER).ok_or(Error::Protocol("invalid frame length"))?;
    if size > MAX_FRAME_PAYLOAD {
        return Err(Error::Limit("frame size"));
    }
    Ok(size)
}

pub(crate) struct Frame {
    pub(crate) flags: u16,
    pub(crate) bytes: Vec<u8>,
}

#[derive(Default)]
struct Frames {
    frames: Vec<Frame>,
    size: usize,
}

impl Frames {
    fn add(&mut self, frame: Frame) -> Result<()> {
        self.size += HEADER + frame.bytes.len();
        if self.size > MAX_MESSAGE || self.frames.len() == MAX_FRAMES {
            return Err(Error::Limit("message size or frame count"));
        }
        self.frames.push(frame);
        Ok(())
    }
}

/// CP2 can wrap a message in fragment envelopes, independently of TCP reads.
#[derive(Default)]
pub(crate) struct Reader {
    pending: HashMap<i64, Frames>,
    pub(crate) entry_limit: Option<(i32, i64, usize)>,
}

impl Reader {
    pub(crate) async fn message(&mut self, input: &mut (impl AsyncRead + Unpin)) -> Result<Message> {
        loop {
            let envelope = read_frame(input).await?;
            let flags = envelope.flags;
            if flags & WHOLE == WHOLE {
                let mut complete = Frames::default();
                complete.add(envelope)?;
                read_tail(input, &mut complete, flags, self.entry_limit).await?;
                return Message::new(complete.frames);
            }
            if flags & (FINAL | STRUCTURE) != 0 || envelope.bytes.len() != 8 {
                return Err(Error::Protocol("invalid fragment envelope"));
            }
            let id = long(&envelope.bytes, 0)?;
            let mut fragment = if flags & BEGIN_FRAGMENT != 0 {
                if self.pending.contains_key(&id) {
                    return Err(Error::Protocol("duplicate first fragment"));
                }
                if self.pending.len() == MAX_PARTIAL_MESSAGES {
                    return Err(Error::Limit("pending fragmented messages"));
                }
                Frames::default()
            } else {
                self.pending.remove(&id).ok_or(Error::Protocol("missing first fragment"))?
            };
            read_tail(input, &mut fragment, flags, self.entry_limit).await?;
            if flags & END_FRAGMENT != 0 {
                return Message::new(fragment.frames);
            }
            self.pending.insert(id, fragment);
        }
    }
}

async fn read_tail(
    input: &mut (impl AsyncRead + Unpin),
    frames: &mut Frames,
    mut flags: u16,
    entry_limit: Option<(i32, i64, usize)>,
) -> Result<()> {
    while flags & FINAL == 0 {
        let (length, frame_flags) = read_frame_header(input).await?;
        // EntryView consists of the response header, BEGIN, the fixed metadata, the
        // echoed key, and the value. Stop at its announced size before allocating it.
        if let Some((kind, correlation, limit)) = entry_limit
            && let [initial, begin, fixed, _key] = frames.frames.as_slice()
            && begin.flags & STRUCTURE == BEGIN
            && initial.flags & EVENT == 0
            && int(&initial.bytes, 0)? == kind
            && long(&initial.bytes, 4)? == correlation
            && frame_flags & STRUCTURE == 0
            && length.saturating_sub(HEADER) > limit
        {
            let mut heap_header = [0; 8];
            input.read_exact(&mut heap_header).await?;
            return Err(Error::EntryTooLarge {
                size: length - HEADER,
                type_id: i32::from_be_bytes(field(&heap_header, 4)?),
                observed: super::entry_revision(&fixed.bytes, &initial.bytes)?,
            });
        }
        let frame = read_payload(input, length, frame_flags).await?;
        flags = frame.flags;
        frames.add(frame)?;
    }
    Ok(())
}

async fn read_frame(input: &mut (impl AsyncRead + Unpin)) -> Result<Frame> {
    let (length, flags) = read_frame_header(input).await?;
    read_payload(input, length, flags).await
}

async fn read_frame_header(input: &mut (impl AsyncRead + Unpin)) -> Result<(usize, u16)> {
    let mut header = [0; HEADER];
    input.read_exact(&mut header).await?;
    Ok((u32::from_le_bytes(field(&header, 0)?) as usize, u16::from_le_bytes(field(&header, 4)?)))
}

async fn read_payload(input: &mut (impl AsyncRead + Unpin), length: usize, flags: u16) -> Result<Frame> {
    let size = bounded_frame_size(length)?;
    let marker = flags & STRUCTURE;
    if marker.count_ones() > 1 || (marker & (END | NULL) != 0 && size != 0) {
        return Err(Error::Protocol("invalid structure frame"));
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).await?;
    Ok(Frame { flags, bytes })
}

pub(crate) struct Message {
    pub(crate) initial: Frame,
    rest: IntoIter<Frame>,
}

impl Message {
    fn new(frames: Vec<Frame>) -> Result<Self> {
        let mut rest = frames.into_iter();
        let initial = rest.next().ok_or(Error::Protocol("missing initial frame"))?;
        if initial.flags & STRUCTURE != 0 {
            return Err(Error::Protocol("invalid initial frame"));
        }
        Ok(Self { initial, rest })
    }

    pub(crate) fn peek(&self, marker: u16) -> bool {
        self.rest.as_slice().first().is_some_and(|frame| frame.flags & STRUCTURE == marker)
    }

    fn take(&mut self, marker: u16) -> Result<Vec<u8>> {
        let frame = self.rest.next().ok_or(Error::Protocol("missing field frame"))?;
        if frame.flags & STRUCTURE != marker {
            return Err(Error::Protocol("unexpected field frame"));
        }
        Ok(frame.bytes)
    }

    pub(crate) fn marker(&mut self, marker: u16) -> Result<()> {
        if !self.take(marker)?.is_empty() {
            return Err(Error::Protocol("unexpected structure payload"));
        }
        Ok(())
    }

    pub(crate) fn value(&mut self) -> Result<Vec<u8>> {
        self.take(0)
    }

    pub(crate) fn string(&mut self) -> Result<String> {
        text(self.value()?)
    }

    /// Finish an already opened structure, including any future extension fields.
    pub(crate) fn skip_to_end(&mut self) -> Result<()> {
        let mut depth = 1;
        for frame in self.rest.by_ref() {
            match frame.flags & STRUCTURE {
                BEGIN => depth += 1,
                END => {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(());
                    }
                }
                _ => {}
            }
        }
        Err(Error::Protocol("unclosed data structure"))
    }

    pub(crate) fn finish(&self) -> Result<()> {
        if !self.rest.as_slice().is_empty() {
            return Err(Error::Protocol("unexpected trailing frames"));
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "tests/wire.rs"]
mod tests;
