use super::{Error, Result, wire::MAX_FRAME_PAYLOAD};

const BOOLEAN: i32 = -4;
const INTEGER: i32 = -7;
const LONG: i32 = -8;
const DOUBLE: i32 = -10;
const STRING: i32 = -11;
const JSON: i32 = -130;
const HEADER: usize = 8;

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    String(String),
    I32(i32),
    I64(i64),
    Double(f64),
    Boolean(bool),
    /// JSON text represented as HazelcastJsonValue.
    Json(String),
}

#[derive(Debug, PartialEq)]
pub enum Decoded<'a> {
    Known(Value),
    Opaque { type_id: i32, bytes: &'a [u8] },
}

/// Hazelcast HeapData, including its original partition hash and type header.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Data(Vec<u8>);

impl Value {
    pub fn encode(&self) -> Result<Data> {
        let type_id = match self {
            Self::String(_) => STRING,
            Self::I32(_) => INTEGER,
            Self::I64(_) => LONG,
            Self::Double(_) => DOUBLE,
            Self::Boolean(_) => BOOLEAN,
            Self::Json(_) => JSON,
        };
        let mut bytes = Vec::from(0i32.to_be_bytes());
        bytes.extend(type_id.to_be_bytes());
        match self {
            Self::String(text) | Self::Json(text) => {
                if text.len() > MAX_FRAME_PAYLOAD - HEADER - 4 {
                    return Err(Error::Limit("serialized string"));
                }
                bytes.extend((text.len() as i32).to_be_bytes());
                bytes.extend(text.as_bytes());
            }
            Self::I32(value) => bytes.extend(value.to_be_bytes()),
            Self::I64(value) => bytes.extend(value.to_be_bytes()),
            Self::Double(value) => bytes.extend(value.to_be_bytes()),
            Self::Boolean(value) => bytes.push(u8::from(*value)),
        }
        Ok(Data(bytes))
    }
}

impl Data {
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self> {
        if bytes.len() < HEADER {
            return Err(Error::Protocol("truncated HeapData header"));
        }
        if bytes.len() > MAX_FRAME_PAYLOAD {
            return Err(Error::Limit("HeapData"));
        }
        Ok(Self(bytes))
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn type_id(&self) -> i32 {
        i32::from_be_bytes(self.0[4..HEADER].try_into().expect("HeapData header"))
    }

    pub(crate) fn data_type(&self) -> String {
        match self.type_id() {
            BOOLEAN => "Boolean",
            INTEGER => "Integer",
            LONG => "Long",
            DOUBLE => "Double",
            STRING => "String",
            JSON => "JSON",
            type_id => return format!("Raw bytes (type {type_id})"),
        }
        .into()
    }

    pub fn decode(&self) -> Result<Decoded<'_>> {
        let payload = &self.0[HEADER..];
        let invalid = Error::Protocol("invalid serialized value");
        let value = match self.type_id() {
            BOOLEAN => match payload {
                [0] => Value::Boolean(false),
                [1] => Value::Boolean(true),
                _ => return Err(invalid),
            },
            INTEGER => Value::I32(i32::from_be_bytes(payload.try_into().map_err(|_| invalid)?)),
            LONG => Value::I64(i64::from_be_bytes(payload.try_into().map_err(|_| invalid)?)),
            DOUBLE => Value::Double(f64::from_be_bytes(payload.try_into().map_err(|_| invalid)?)),
            type_id @ (STRING | JSON) => {
                let (size, text) = payload.split_at_checked(4).ok_or(invalid)?;
                let size = u32::from_be_bytes(size.try_into().expect("four-byte length"));
                if size as usize != text.len() {
                    return Err(Error::Protocol("invalid serialized string length"));
                }
                let text =
                    std::str::from_utf8(text).map_err(|_| Error::Protocol("invalid serialized UTF-8"))?.to_owned();
                if type_id == STRING { Value::String(text) } else { Value::Json(text) }
            }
            type_id => {
                return Ok(Decoded::Opaque { type_id, bytes: &self.0 });
            }
        };
        Ok(Decoded::Known(value))
    }

    pub fn partition_hash(&self) -> i32 {
        let explicit = i32::from_be_bytes(self.0[..4].try_into().expect("HeapData header"));
        if explicit != 0 {
            return explicit;
        }
        murmur3(&self.0[HEADER..])
    }

    pub(crate) fn partition(&self, count: i32) -> i32 {
        match self.partition_hash() {
            i32::MIN => 0,
            hash => hash.abs() % count,
        }
    }
}

fn murmur3(payload: &[u8]) -> i32 {
    fn mix(word: u32) -> u32 {
        word.wrapping_mul(0xcc9e_2d51).rotate_left(15).wrapping_mul(0x1b87_3593)
    }

    let mut hash = 0x0100_0193u32;
    let (blocks, tail) = payload.as_chunks::<4>();
    for block in blocks {
        hash ^= mix(u32::from_le_bytes(*block));
        hash = hash.rotate_left(13).wrapping_mul(5).wrapping_add(0xe654_6b64);
    }
    let mut word = [0; 4];
    word[..tail.len()].copy_from_slice(tail);
    hash ^= mix(u32::from_le_bytes(word));
    hash ^= payload.len() as u32;
    hash = (hash ^ (hash >> 16)).wrapping_mul(0x85eb_ca6b);
    hash = (hash ^ (hash >> 13)).wrapping_mul(0xc2b2_ae35);
    (hash ^ (hash >> 16)) as i32
}

#[cfg(test)]
#[path = "tests/data.rs"]
mod tests;
