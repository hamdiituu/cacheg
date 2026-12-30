//! Credential redaction. No log line, error, activity entry, profile row or
//! renderer payload may contain an unredacted URI or known secret material.
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

const MASK: &str = "<redacted>";

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($source).unwrap());
    };
}

pattern!(USERINFO, r#"(?i)([a-z][a-z0-9+.-]*://)[^/\s?#"'\x60]*@([^/\s?#@"'\x60]+)"#);
pattern!(ASSIGNMENT, r"(?i)\b(password|passwd|pwd|secret|token|aws_session_token)\s*=\s*([^\s,;&]+)");
pattern!(SECRET_KEY, r"(?i)password|secret|token|credential|passphrase");

pub fn redact_text(text: &str) -> String {
    let masked = USERINFO.replace_all(text, "${1}<redacted>@${2}");
    ASSIGNMENT.replace_all(&masked, "$1=<redacted>").into_owned()
}

pub fn contains_known_secret_material(text: &str) -> bool {
    USERINFO.find_iter(text).any(|uri| !uri.as_str().contains("://<redacted>@"))
        || ASSIGNMENT.captures_iter(text).any(|hit| &hit[2] != MASK)
}

pub fn value_contains_known_secret_material(value: &Value) -> bool {
    match value {
        Value::String(text) => contains_known_secret_material(text),
        Value::Array(items) => items.iter().any(value_contains_known_secret_material),
        Value::Object(map) => map.values().any(value_contains_known_secret_material),
        _ => false,
    }
}

/// Deep redactor for log and audit payloads.
pub fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(text)),
        Value::Array(items) => items.iter().map(redact_value).collect(),
        Value::Object(map) => map
            .iter()
            .map(|(key, item)| {
                let item = if SECRET_KEY.is_match(key) { MASK.into() } else { redact_value(item) };
                (key.clone(), item)
            })
            .collect(),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn masks_userinfo_including_raw_at_signs() {
        for (input, expected) in [
            ("redis://alice:s3cret@db.example.com:6379/app", "redis://<redacted>@db.example.com:6379/app"),
            ("redis://user:p@ss@host:6379/db", "redis://<redacted>@host:6379/db"),
            (
                "rediss://u:a@b@c@cluster.example.net/?authSource=admin",
                "rediss://<redacted>@cluster.example.net/?authSource=admin",
            ),
            ("redis://user:pw@host?appName=a@b", "redis://<redacted>@host?appName=a@b"),
            ("redis://host/db?appName=a@b", "redis://host/db?appName=a@b"),
            ("redis://localhost:6379/mydb?directConnection=true", "redis://localhost:6379/mydb?directConnection=true"),
            ("connect password=hunter2 now", "connect password=<redacted> now"),
        ] {
            assert_eq!(redact_text(input), expected);
        }
        assert!(!redact_text("rediss://bob:p%40ss@c.example.net/prod?retryWrites=true").contains("p%40ss"));
        assert!(!redact_text("failed for redis://u:p@h/ here").contains("u:p@"));
    }

    #[test]
    fn redacts_deeply() {
        let out = redact_value(&json!({
            "uri": "redis://u:p@h/db",
            "nested": { "password": "x", "list": ["token=abc", "ok"] },
        }));
        assert_eq!(out["nested"]["password"], "<redacted>");
        assert_eq!(out["nested"]["list"], json!(["token=<redacted>", "ok"]));
        assert!(!out.to_string().contains("u:p@"));
    }

    #[test]
    fn detects_persistable_credentials_without_rejecting_ordinary_text() {
        assert!(contains_known_secret_material(r#"const uri = "redis://user:pass@host/db""#));
        assert!(contains_known_secret_material(r#"const token = "secret-value""#));
        assert!(!contains_known_secret_material(r#"{ token: "hashed-value" }"#));
        assert!(!contains_known_secret_material("password=<redacted>"));
    }
}
