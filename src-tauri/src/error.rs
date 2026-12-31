use serde::Serialize;

use crate::redaction::redact_text;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Category {
    Validation,
    LocalPersistence,
    SecureStorageFailure,
    NotFound,
    Unknown,
    Unreachable,
    Timeout,
    Authentication,
    Tls,
    WrongClusterName,
    WrongServerKind,
    Cancelled,
    ConnectionLimit,
    Disconnected,
    ReadOnly,
    Conflict,
    UnknownWriteOutcome,
    ValueTooLarge,
    ServerFull,
    PermissionDenied,
    ListingBusy,
    ListingRefused,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub category: Category,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

pub type Result<T, E = AppError> = std::result::Result<T, E>;

impl AppError {
    pub fn new(category: Category, message: impl Into<String>) -> Self {
        Self { category, message: message.into(), cause_message: None, duration_ms: None }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(Category::Validation, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(Category::NotFound, message)
    }

    pub fn persistence(action: &str, error: impl std::fmt::Display) -> Self {
        Self::new(Category::LocalPersistence, format!("Failed to {action}: {error}"))
    }

    pub fn redacted(mut self) -> Self {
        self.message = redact_text(&self.message);
        self.cause_message = self.cause_message.map(|text| redact_text(&text));
        self
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}
