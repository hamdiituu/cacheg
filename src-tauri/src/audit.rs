//! Activity log: one entry per user-visible operation. Logging never blocks or
//! fails the operation it describes; problems surface as "health".
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};

use crate::error::{AppError, Category, Result};
use crate::redaction::{
    contains_known_secret_material, redact_text, redact_value, value_contains_known_secret_material,
};
use crate::settings::normalize_settings;
use crate::storage::{Database, FinishAudit};
use crate::util::{new_id, now_ms, truncate_utf8};

const MAX_DETAIL_BYTES: usize = 32 * 1024;
const REDACTED: &str = "[redacted: credential material detected]";

#[derive(Debug, Default, Clone)]
pub struct AuditContext {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub category: &'static str,
    pub action: &'static str,
    pub origin: &'static str,
    pub operation_class: &'static str,
    pub summary: String,
    pub detail: Option<Value>,
}

impl AuditContext {
    pub fn new(category: &'static str, action: &'static str, class: &'static str, summary: impl Into<String>) -> Self {
        // What the interface does by itself is of the class "background" too.
        let origin = if class == "background" { "background" } else { "user" };
        Self { category, action, origin, operation_class: class, summary: summary.into(), ..Default::default() }
    }

    pub fn detail(mut self, detail: Value) -> Self {
        self.detail = Some(detail);
        self
    }
}

#[derive(Default)]
struct State {
    health_message: Option<String>,
    changes_since_prune: u32,
}

type Emitter = Box<dyn Fn(Value) + Send + Sync>;

pub struct AuditService {
    db: Arc<Database>,
    emit: Emitter,
    state: Mutex<State>,
}

impl AuditService {
    /// `emit` receives `AuditChangedEvent` values.
    pub fn new(db: Arc<Database>, emit: impl Fn(Value) + Send + Sync + 'static) -> Self {
        let service = Self { db, emit: Box::new(emit), state: Mutex::default() };
        service.attempt(|| {
            service.db.mark_running_audits_interrupted(now_ms())?;
            service.prune()
        });
        service
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn begin(&self, context: &AuditContext) -> Option<String> {
        let id = new_id();
        let connection_name = context.connection_name.clone().unwrap_or_else(|| match &context.connection_id {
            Some(id) => self
                .db
                .profile(id)
                .ok()
                .flatten()
                .map_or_else(|| "Deleted connection".into(), |profile| profile.fields.name),
            None => "Local workspace".into(),
        });
        let mut entry = Map::new();
        let mut set = |key: &str, value: Option<Value>| {
            if let Some(value) = value {
                entry.insert(key.into(), value);
            }
        };
        set("id", Some(id.clone().into()));
        set("startedAt", Some(now_ms().into()));
        set("connectionId", context.connection_id.clone().map(Into::into));
        set("connectionName", Some(stored_text(&connection_name, 200).into()));
        set("category", Some(context.category.into()));
        set("action", Some(context.action.into()));
        set("origin", Some(context.origin.into()));
        set("operationClass", Some(context.operation_class.into()));
        set("summary", Some(stored_text(&context.summary, 500).into()));
        set("detail", context.detail.as_ref().map(sanitize_detail));
        let ok = self.attempt(|| {
            self.db.begin_audit(&entry)?;
            (self.emit)(json!({ "kind": "created", "entryId": id }));
            let due = {
                let mut state = self.state();
                state.changes_since_prune += 1;
                let due = state.changes_since_prune >= 100;
                if due {
                    state.changes_since_prune = 0;
                }
                due
            };
            if due { self.prune() } else { Ok(0) }
        });
        ok.then_some(id)
    }

    pub fn finish(&self, id: Option<&str>, started_at: i64, mut update: FinishAudit) {
        let Some(id) = id else { return };
        let completed_at = now_ms();
        update.duration_ms.get_or_insert((completed_at - started_at) as f64);
        update.error_message = update.error_message.map(|message| error_text(&message));
        self.attempt(|| {
            self.db.finish_audit(id, completed_at, &update)?;
            (self.emit)(json!({ "kind": "updated", "entryId": id }));
            Ok(0)
        });
    }

    pub fn run<T>(&self, context: AuditContext, operation: impl FnOnce() -> Result<T>) -> Result<T> {
        let started_at = now_ms();
        let id = self.begin(&context);
        let result = operation();
        let update = match &result {
            Ok(_) => FinishAudit { status: "success", ..Default::default() },
            Err(error) => failure(error),
        };
        self.finish(id.as_deref(), started_at, update);
        result
    }

    pub async fn run_async<T>(&self, context: AuditContext, operation: impl Future<Output = Result<T>>) -> Result<T> {
        let started_at = now_ms();
        let id = self.begin(&context);
        let result = operation.await;
        let update = match &result {
            Ok(_) => FinishAudit { status: "success", ..Default::default() },
            Err(error) => failure(error),
        };
        self.finish(id.as_deref(), started_at, update);
        result
    }

    pub fn summary(&self, filter: &Value, bucket: &str) -> Result<Value> {
        let mut summary = self.db.audit_summary(filter, bucket)?;
        summary["health"] = match &self.state().health_message {
            Some(message) => json!({ "healthy": false, "message": message }),
            None => json!({ "healthy": true }),
        };
        Ok(summary)
    }

    pub fn delete_entry(&self, id: &str) -> Result<usize> {
        let count = self.db.remove_audit(id)?;
        if count > 0 {
            (self.emit)(json!({ "kind": "deleted", "entryId": id }));
        }
        Ok(count)
    }

    pub fn clear(&self, filter: &Value) -> Result<usize> {
        let count = self.db.clear_audit(filter)?;
        (self.emit)(json!({ "kind": "cleared" }));
        Ok(count)
    }

    fn prune(&self) -> Result<usize> {
        let audit = &normalize_settings(&self.db.app_settings())["audit"];
        self.db.prune_audit(
            audit["retentionDays"].as_i64().unwrap_or(90),
            audit["maxEntries"].as_i64().unwrap_or(50_000),
            now_ms(),
        )
    }

    pub fn prune_safely(&self) {
        self.attempt(|| self.prune());
    }

    /// Run a log write; a failure only changes the reported health.
    fn attempt(&self, operation: impl FnOnce() -> Result<usize>) -> bool {
        let message = operation().err().map(|error| error_text(&error.message));
        let ok = message.is_none();
        let changed = {
            let mut state = self.state();
            let changed = !ok || state.health_message.is_some();
            state.health_message = message;
            changed
        };
        if changed {
            (self.emit)(json!({ "kind": "health" }));
        }
        ok
    }
}

fn failure(error: &AppError) -> FinishAudit {
    FinishAudit {
        status: if error.category == Category::Cancelled { "cancelled" } else { "error" },
        error_category: Some(category_name(error.category)),
        error_message: Some(error.message.clone()),
        ..Default::default()
    }
}

pub fn category_name(category: Category) -> String {
    format!("{category:?}")
}

fn error_text(message: &str) -> String {
    redact_text(message).chars().take(2_000).collect()
}

fn stored_text(text: &str, max: usize) -> String {
    if contains_known_secret_material(text) {
        return REDACTED.into();
    }
    redact_text(text).chars().take(max).collect()
}

fn sanitize_detail(detail: &Value) -> Value {
    if value_contains_known_secret_material(detail) {
        return json!({ "value": REDACTED });
    }
    let redacted = redact_value(detail);
    let text = redacted.to_string();
    if text.len() <= MAX_DETAIL_BYTES {
        return redacted;
    }
    json!({
        "preview": truncate_utf8(&text, MAX_DETAIL_BYTES - 300),
        "truncated": true,
        "originalBytes": text.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_success_and_failure_without_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("test.db")).unwrap());
        let service = AuditService::new(db.clone(), |_| ());
        let context = || AuditContext::new("connection", "profile.update", "connection", "Update profile");
        service.run(context().detail(json!({ "password": "hidden" })), || Ok(())).unwrap();
        let failure = service.run(context(), || Err::<(), _>(AppError::validation("password=example")));
        assert!(failure.is_err());
        let page = db.list_audit(&Value::Null, 100, 0).unwrap();
        assert_eq!(page["total"], 2);
        assert!(!page.to_string().contains("hidden"));
        assert!(!page.to_string().contains("example"));
        assert!(page.to_string().contains("success"));
        assert!(page.to_string().contains("error"));
    }
}
