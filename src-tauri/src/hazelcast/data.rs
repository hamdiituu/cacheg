use super::{Error, Result, wire::MAX_FRAME_PAYLOAD};

const BYTE: i32 = -3;
const BOOLEAN: i32 = -4;
const CHAR: i32 = -5;
const SHORT: i32 = -6;
const INTEGER: i32 = -7;
const LONG: i32 = -8;
const FLOAT: i32 = -9;
const DOUBLE: i32 = -10;
const STRING: i32 = -11;
const BIG_INTEGER: i32 = -26;
const BIG_DECIMAL: i32 = -27;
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
        Self::type_name(self.type_id())
    }

    pub(super) fn type_name(type_id: i32) -> String {
        match type_id {
            BYTE => "Byte",
            BOOLEAN => "Boolean",
            CHAR => "Character",
            SHORT => "Short",
            INTEGER => "Integer",
            LONG => "Long",
            FLOAT => "Float",
            DOUBLE => "Double",
            STRING => "String",
            BIG_INTEGER => "BigInteger",
            BIG_DECIMAL => "BigDecimal",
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

    pub(crate) fn value_text(&self) -> Option<String> {
        match self.decode().ok()? {
            Decoded::Known(Value::String(text) | Value::Json(text)) => Some(text),
            Decoded::Known(Value::I32(value)) => Some(value.to_string()),
            Decoded::Known(Value::I64(value)) => Some(value.to_string()),
            Decoded::Known(Value::Double(value)) => Some(value.to_string()),
            Decoded::Known(Value::Boolean(value)) => Some(value.to_string()),
            Decoded::Opaque { type_id, .. } => {
                let payload = &self.0[HEADER..];
                match type_id {
                    BYTE => Some(i8::from_be_bytes(payload.try_into().ok()?).to_string()),
                    SHORT => Some(i16::from_be_bytes(payload.try_into().ok()?).to_string()),
                    CHAR => {
                        char::from_u32(u16::from_be_bytes(payload.try_into().ok()?).into()).map(|char| char.to_string())
                    }
                    FLOAT => Some(f32::from_be_bytes(payload.try_into().ok()?).to_string()),
                    BIG_INTEGER | BIG_DECIMAL => java_big_number(payload, type_id == BIG_DECIMAL),
                    _ => None,
                }
            }
        }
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

fn java_big_number(payload: &[u8], decimal: bool) -> Option<String> {
    use std::fmt::Write;

    let (length, payload) = payload.split_at_checked(4)?;
    let size = u32::from_be_bytes(length.try_into().ok()?) as usize;
    // Bound the work for binary-to-decimal conversion independently of the wire limit.
    if !(1..=4096).contains(&size) {
        return None;
    }
    let (integer, scale) = payload.split_at_checked(size)?;
    let scale = if decimal {
        i32::from_be_bytes(scale.try_into().ok()?)
    } else if scale.is_empty() {
        0
    } else {
        return None;
    };

    // Convert the magnitude to base 10^9 limbs. Java encodes the integer in two's complement.
    let negative = integer[0] & 128 != 0;
    let mut magnitude = integer.to_vec();
    if negative {
        let mut carry = 1u16;
        for byte in magnitude.iter_mut().rev() {
            carry += u16::from(!*byte);
            *byte = carry as u8;
            carry >>= 8;
        }
    }
    let mut limbs = vec![0u64];
    for byte in magnitude {
        let mut carry = u64::from(byte);
        for limb in &mut limbs {
            let product = *limb * 256 + carry;
            *limb = product % 1_000_000_000;
            carry = product / 1_000_000_000;
        }
        if carry != 0 {
            limbs.push(carry);
        }
    }
    let mut limbs = limbs.iter().rev();
    let mut text = if negative { String::from("-") } else { String::new() };
    write!(text, "{}", limbs.next()?).ok()?;
    for limb in limbs {
        write!(text, "{limb:09}").ok()?;
    }
    if scale != 0 {
        write!(text, "e{}", -i64::from(scale)).ok()?;
    }
    Some(text)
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

/// Encode exactly the Java serializer requested by a cache value editor.
pub(crate) fn encode_scalar(kind: &str, text: &str) -> Result<Data> {
    let invalid = Error::InvalidInput("value does not fit its serialization type");
    let (id, payload) = match kind {
        "String" => return Value::String(text.into()).encode(),
        "JSON" => return Value::Json(text.into()).encode(),
        "Boolean" => return Value::Boolean(text.parse().map_err(|_| invalid)?).encode(),
        "Byte" => (BYTE, text.parse::<i8>().map_err(|_| invalid)?.to_be_bytes().to_vec()),
        "Short" => (SHORT, text.parse::<i16>().map_err(|_| invalid)?.to_be_bytes().to_vec()),
        "Integer" => (INTEGER, text.parse::<i32>().map_err(|_| invalid)?.to_be_bytes().to_vec()),
        "Long" => (LONG, text.parse::<i64>().map_err(|_| invalid)?.to_be_bytes().to_vec()),
        "Float" => (FLOAT, float(text, str::parse::<f32>, f32::is_finite)?.to_be_bytes().to_vec()),
        "Double" => (DOUBLE, float(text, str::parse::<f64>, f64::is_finite)?.to_be_bytes().to_vec()),
        "BigInteger" => (BIG_INTEGER, big_number(text, false).ok_or(invalid)?),
        "BigDecimal" => (BIG_DECIMAL, big_number(text, true).ok_or(invalid)?),
        _ => return Err(invalid),
    };
    let mut bytes = Vec::from(0i32.to_be_bytes());
    bytes.extend(id.to_be_bytes());
    bytes.extend(payload);
    Ok(Data(bytes))
}

fn float<T>(
    text: &str,
    parse: impl FnOnce(&str) -> std::result::Result<T, std::num::ParseFloatError>,
    finite: impl FnOnce(T) -> bool,
) -> Result<T>
where
    T: Copy,
{
    let invalid = Error::InvalidInput("value does not fit its serialization type");
    let value = parse(text).map_err(|_| invalid)?;
    if matches!(text, "NaN" | "inf" | "-inf" | "Infinity" | "-Infinity") || finite(value) {
        Ok(value)
    } else {
        Err(Error::InvalidInput("value does not fit its serialization type"))
    }
}

fn big_number(text: &str, decimal: bool) -> Option<Vec<u8>> {
    let negative = text.starts_with('-');
    let text = text.strip_prefix(['-', '+']).unwrap_or(text);
    let (coefficient, exponent) = if decimal {
        if let Some((coefficient, exponent)) = text.split_once(['e', 'E']) {
            (coefficient, exponent.parse::<i64>().ok()?)
        } else {
            (text, 0)
        }
    } else {
        (text, 0)
    };
    let mut scale = None;
    let mut digits = 0;
    let mut magnitude = vec![0u8];
    for byte in coefficient.bytes() {
        if byte == b'.' && decimal && scale.is_none() {
            scale = Some(0i64);
            continue;
        }
        if !byte.is_ascii_digit() {
            return None;
        }
        digits += 1;
        if digits > 9865 {
            return None;
        }
        scale = scale.map(|count| count + 1);
        let mut carry = u16::from(byte - b'0');
        for part in &mut magnitude {
            carry += u16::from(*part) * 10;
            *part = carry as u8;
            carry >>= 8;
        }
        if carry != 0 {
            magnitude.push(carry as u8);
        }
        if magnitude.len() > 4096 {
            return None;
        }
    }
    if digits == 0 {
        return None;
    }
    if negative && magnitude.iter().any(|byte| *byte != 0) {
        let mut carry = 1u16;
        for byte in &mut magnitude {
            carry += u16::from(!*byte);
            *byte = carry as u8;
            carry >>= 8;
        }
        if magnitude.last()? & 128 == 0 {
            magnitude.push(255);
        }
    } else if magnitude.last()? & 128 != 0 {
        magnitude.push(0);
    }
    if magnitude.len() > 4096 {
        return None;
    }
    let mut payload = Vec::from((magnitude.len() as u32).to_be_bytes());
    payload.extend(magnitude.into_iter().rev());
    if decimal {
        let scale = i32::try_from(scale.unwrap_or_default().checked_sub(exponent)?).ok()?;
        payload.extend(scale.to_be_bytes());
    }
    Some(payload)
}

#[cfg(test)]
mod edit_tests {
    use super::*;

    #[test]
    fn serializes_scalars_with_their_original_java_type_and_precision() {
        for (kind, value, type_id) in [
            ("Byte", "-128", BYTE),
            ("Short", "32767", SHORT),
            ("Integer", "-2147483648", INTEGER),
            ("Long", "9223372036854775807", LONG),
            ("Float", "1.5", FLOAT),
            ("Double", "-12.125", DOUBLE),
            ("BigInteger", "-9223372036854775809", BIG_INTEGER),
            ("BigInteger", "128", BIG_INTEGER),
            ("BigDecimal", "-12345e-6", BIG_DECIMAL),
            ("Boolean", "true", BOOLEAN),
            ("JSON", "{ \"x\":0 }", JSON),
        ] {
            let data = encode_scalar(kind, value).unwrap();
            assert_eq!(data.type_id(), type_id);
            assert_eq!(data.value_text().as_deref(), Some(value));
        }
        assert!(encode_scalar("Character", "A").is_err());
        assert!(encode_scalar("Byte", "128").is_err());
        assert!(encode_scalar("BigDecimal", "1e2147483649").is_err());
        assert!(encode_scalar("Float", "1e200").is_err());
    }
}
