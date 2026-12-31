use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use super::{SINGLE_LIMIT, Selection, redis, resp};
use crate::error::{AppError, Category, Result};
use crate::{hazelcast, keys::Scope, storage::ConnectionFields};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    pub(crate) action: Action,
    pub(crate) kind: Kind,
    pub(crate) value: Option<Encoded>,
    pub(crate) member: Option<Encoded>,
    pub(crate) target: Option<String>,
    pub(crate) score: Option<String>,
    pub(crate) items: Option<Vec<Item>>,
    pub(crate) ttl: Option<String>,
    pub(crate) scope: Option<Scope>,
    pub(crate) name: Option<String>,
}

/// One member of a collection, or one field of a stream entry.
#[derive(Deserialize)]
pub(crate) struct Item {
    pub(super) member: Option<Encoded>,
    pub(super) value: Option<Encoded>,
    pub(super) score: Option<String>,
    /// Starts a stream entry. `*` lets the server choose the ID.
    pub(super) id: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Create,
    Save,
    AddItem,
    SaveItem,
    DeleteItem,
    Delete,
    Ttl,
}

impl Action {
    pub(crate) fn audit(self) -> (&'static str, &'static str) {
        match self {
            Self::Create => ("key.create", "Create key"),
            Self::Save => ("key.save", "Save value"),
            Self::AddItem => ("key.item.add", "Add item"),
            Self::SaveItem => ("key.item.save", "Save item"),
            Self::DeleteItem => ("key.item.delete", "Delete item"),
            Self::Delete => ("key.delete", "Delete key"),
            Self::Ttl => ("key.ttl", "Change key expiry"),
        }
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    String,
    Hash,
    List,
    Set,
    Zset,
    Stream,
    Item,
    Boolean,
    Byte,
    Short,
    Integer,
    Long,
    Float,
    Double,
    Json,
    BigInteger,
    BigDecimal,
}

impl Kind {
    pub(super) fn redis_name(self) -> Option<&'static str> {
        match self {
            Self::String => Some("string"),
            Self::Hash => Some("hash"),
            Self::List => Some("list"),
            Self::Set => Some("set"),
            Self::Zset => Some("zset"),
            Self::Stream => Some("stream"),
            Self::Json => Some(super::redis::JSON),
            _ => None,
        }
    }

    pub(super) fn collection(self) -> bool {
        matches!(self, Self::Hash | Self::List | Self::Set | Self::Zset)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Text,
    Json,
    Hex,
}

#[derive(Deserialize)]
pub(crate) struct Encoded {
    format: Format,
    text: String,
}

impl Encoded {
    pub(in crate::keys) fn bytes(&self, limit: usize) -> Result<Vec<u8>> {
        let bytes = match self.format {
            Format::Text => self.text.as_bytes().to_vec(),
            Format::Json => {
                // Validate syntax without converting numbers or reserializing the source.
                serde_json::from_str::<&serde_json::value::RawValue>(&self.text)
                    .map_err(|_| AppError::validation("Enter valid JSON."))?;
                self.text.as_bytes().to_vec()
            }
            Format::Hex => {
                let mut digits = self.text.bytes().filter(|byte| !byte.is_ascii_whitespace());
                let mut bytes = Vec::new();
                while let Some(high) = digits.next() {
                    let digit = |byte: u8| (byte as char).to_digit(16).map(|n| n as u8);
                    let pair = digit(high)
                        .zip(digits.next().and_then(digit))
                        .ok_or_else(|| AppError::validation("Enter hexadecimal bytes in pairs."))?;
                    if bytes.len() == limit {
                        return Err(too_large());
                    }
                    bytes.push(pair.0 * 16 + pair.1);
                }
                bytes
            }
        };
        if bytes.len() > limit {
            return Err(too_large());
        }
        Ok(bytes)
    }

    /// JSON documents keep their type whatever format the draft was typed in.
    pub(super) fn check_json(&self) -> Result<()> {
        serde_json::from_str::<&serde_json::value::RawValue>(&self.text)
            .map(|_| ())
            .map_err(|_| AppError::validation("Enter valid JSON."))
    }

    pub(in crate::keys) fn for_old(&self, old: &[u8], limit: usize) -> Result<Vec<u8>> {
        if !byte_text(old) && !matches!(self.format, Format::Hex) {
            return Err(AppError::validation("Binary values can only be edited as hex."));
        }
        self.bytes(limit)
    }

    pub(super) fn scalar(&self) -> Result<&str> {
        if matches!(self.format, Format::Hex) {
            return Err(AppError::validation("Enter a value in its Hazelcast type."));
        }
        if self.text.len() > SINGLE_LIMIT {
            return Err(too_large());
        }
        Ok(&self.text)
    }
}

pub(in crate::keys) fn byte_text(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok()
        && !bytes.iter().any(|&byte| byte < 32 && !matches!(byte, b'\n' | b'\r' | b'\t') || byte == 127)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::keys) enum Expiry {
    Remove,
    After(u64),
}

pub(in crate::keys) fn expiry(input: Option<&str>, seconds: bool) -> Result<Expiry> {
    let input = input.ok_or_else(|| AppError::validation("Choose an expiry or remove it."))?;
    if input == "persist" {
        return Ok(Expiry::Remove);
    }
    let max = if seconds { u32::MAX as u64 } else { 200_000_000_000_000 };
    let duration = input
        .parse::<u64>()
        .ok()
        .filter(|value| *value > 0 && *value <= max)
        .filter(|_| input.bytes().all(|byte| byte.is_ascii_digit()));
    duration
        .map(Expiry::After)
        .ok_or_else(|| AppError::validation("Enter a positive whole duration within range, or choose Remove expiry."))
}

impl Input {
    pub(in crate::keys) fn value(&self) -> Result<&Encoded> {
        self.value.as_ref().ok_or_else(invalid)
    }
    pub(super) fn member(&self) -> Result<&Encoded> {
        self.member.as_ref().ok_or_else(invalid)
    }
    pub(super) fn target(&self) -> Result<&str> {
        self.target.as_deref().ok_or_else(invalid)
    }

    pub(super) fn score(&self) -> Result<&str> {
        valid_score(self.score.as_deref())
    }

    fn selection(&self, fields: &ConnectionFields) -> Result<Selection> {
        let scope = self.scope.clone().ok_or_else(invalid)?;
        scope.validate(fields)?;
        use base64::{Engine, engine::general_purpose::STANDARD};
        let name = self.name.as_deref().ok_or_else(invalid)?;
        let mut key = STANDARD.decode(name).map_err(|_| invalid())?;
        if key.len() > super::super::MAX_KEY_BYTES {
            return Err(invalid());
        }
        if matches!(scope, Scope::Hazelcast { .. }) {
            let text = String::from_utf8(key).map_err(|_| invalid())?;
            key = hazelcast::Value::String(text).encode().map_err(|_| invalid())?.as_bytes().to_vec();
        }
        Ok(Selection { scope, key, full: false, expected_type: None })
    }
}

pub(super) fn valid_score(score: Option<&str>) -> Result<&str> {
    let text = score.unwrap_or("");
    let valid = matches!(text, "inf" | "+inf" | "-inf") || text.parse::<f64>().is_ok_and(f64::is_finite);
    valid.then_some(text).ok_or_else(|| AppError::validation("Enter a valid sorted set score."))
}

#[derive(Serialize)]
pub(crate) struct Written {
    pub(crate) name: String,
}

pub(crate) type Snapshot = Arc<Mutex<Option<Guard>>>;

pub(crate) enum Guard {
    Redis(Box<redis::Guard>),
    Memcached { key: Vec<u8>, item: super::memcached::Item },
    Hazelcast { selection: Selection, entry: hazelcast::LimitedEntry },
}

pub(crate) async fn apply(
    input: Input,
    fields: ConnectionFields,
    address: String,
    guard: Option<Guard>,
    password: impl std::future::Future<Output = Result<Option<String>>>,
) -> Result<Written> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if input.action == Action::Ttl && input.ttl.is_none() {
        return Err(AppError::validation("Choose an expiry or remove it."));
    }
    if input.action == Action::Create {
        let selection = input.selection(&fields)?;
        let name = STANDARD.encode(&selection.key);
        let result = match &selection.scope {
            Scope::Redis { .. } => redis::create(fields, selection, input, password.await?).await,
            Scope::Memcached => super::memcached::write(&address, &selection.key, None, &input).await,
            Scope::Hazelcast { .. } => super::hazelcast_write::write(&fields, &address, selection, None, &input).await,
        };
        result.map_err(|error| {
            if error.category == Category::Conflict {
                AppError::new(Category::Conflict, "A key with this name already exists.")
            } else {
                error
            }
        })?;
        return Ok(Written { name });
    }
    let guard = guard.ok_or_else(conflict)?;
    let name = match guard {
        Guard::Redis(guard) => {
            let name = STANDARD.encode(&guard.key);
            redis::write(*guard, input).await?;
            name
        }
        Guard::Memcached { key, item } => {
            super::memcached::write(&address, &key, Some(item), &input).await?;
            STANDARD.encode(key)
        }
        Guard::Hazelcast { selection, entry } => {
            let name = STANDARD.encode(&selection.key);
            super::hazelcast_write::write(&fields, &address, selection, Some(entry), &input).await?;
            name
        }
    };
    Ok(Written { name })
}

pub(super) fn save_guard(snapshot: &Snapshot, guard: Guard) {
    *snapshot.lock().unwrap() = Some(guard);
}

pub(crate) fn conflict() -> AppError {
    AppError::new(
        Category::Conflict,
        "The server value or expiry differs from the read. Reload the key before writing again.",
    )
}

pub(crate) fn unknown() -> AppError {
    AppError::new(
        Category::UnknownWriteOutcome,
        "The server did not confirm the write. The result is unknown. Reload to see the current value.",
    )
}

pub(in crate::keys) fn too_large() -> AppError {
    AppError::new(Category::ValueTooLarge, "The value exceeds the supported size limit.")
}

pub(in crate::keys) fn full() -> AppError {
    AppError::new(Category::ServerFull, "The server has insufficient space for this write.")
}

pub(in crate::keys) fn invalid() -> AppError {
    AppError::validation("This write does not match the loaded value or editable type.")
}

pub(super) fn redis_failure(failure: resp::Failure) -> AppError {
    use resp::{Failure, ServerCode};
    match failure {
        Failure::Server(ServerCode::Permission | ServerCode::NoAuth) => {
            AppError::new(Category::PermissionDenied, "Redis or Valkey denied permission for this write.")
        }
        Failure::Server(ServerCode::Full) => full(),
        Failure::Server(ServerCode::TooLarge) => too_large(),
        Failure::Server(_) => AppError::new(Category::ListingRefused, "Redis or Valkey refused the write."),
        _ => unknown(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_bytes_without_normalizing_json() {
        let json = r#" { "x": 900719925474099333, "x": "\u0061", "big": 1e999 } "#;
        let encoded = Encoded { format: Format::Json, text: json.into() };
        assert_eq!(encoded.bytes(1024).unwrap(), json.as_bytes());
        assert!(encoded.for_old(b"\xff", 1024).is_err());
        assert!(Encoded { format: Format::Json, text: "[1,]".into() }.bytes(1024).is_err());
        assert_eq!(Encoded { format: Format::Hex, text: "00 ff\r\n80".into() }.bytes(3).unwrap(), [0, 255, 128]);
        assert!(Encoded { format: Format::Hex, text: "00 f".into() }.bytes(3).is_err());
        assert!(Encoded { format: Format::Hex, text: "00 ff".into() }.bytes(1).is_err());
    }

    #[test]
    fn validates_positive_bounded_ttl_and_explicit_removal() {
        assert_eq!(expiry(Some("persist"), true).unwrap(), Expiry::Remove);
        assert_eq!(expiry(Some("2592001"), true).unwrap(), Expiry::After(2_592_001));
        assert_eq!(expiry(Some("200000000000000"), false).unwrap(), Expiry::After(200_000_000_000_000));
        for value in ["0", "-1", "+2", " 8", "1.5", "1e5", "4294967296", "184467440737095516160"] {
            assert!(expiry(Some(value), true).is_err(), "{value}");
        }
    }
}
