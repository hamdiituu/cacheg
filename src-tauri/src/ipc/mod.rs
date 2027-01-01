//! Validated desktop request routing.
mod connections;
mod console;
mod keys;
mod local;
pub mod schema;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::audit::AuditService;
use crate::connections::Connections;
use crate::error::{AppError, Category, Result};
use crate::storage::Database;
use crate::supervisor::Supervisor;
use crate::update::{Source, Updates};
use crate::vault::SecretVault;

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub struct Ipc {
    recovery: Mutex<Value>,
    db: Arc<Database>,
    audit: Arc<AuditService>,
    connections: Connections,
    updates: Arc<Updates>,
    version: String,
    prune: tokio::task::JoinHandle<()>,
}

pub struct Config {
    pub db: Arc<Database>,
    pub vault: SecretVault,
    pub emit: Emit,
    pub update_source: Option<Source>,
    pub restart: Box<dyn Fn() + Send + Sync>,
    pub version: String,
}

struct Payload(Value);

impl Payload {
    fn text(&self, name: &str) -> &str {
        self.0[name].as_str().unwrap_or_default()
    }

    fn parse<T: DeserializeOwned>(&self) -> Result<T> {
        serde_json::from_value(self.0.clone()).map_err(|_| AppError::validation("Invalid request fields."))
    }
}

impl Ipc {
    pub fn new(config: Config) -> Self {
        let Config { db, vault, emit, update_source, restart, version } = config;
        let changed = emit.clone();
        let audit = Arc::new(AuditService::new(db.clone(), move |event| changed("cacheg:event:audit-changed", event)));
        let retention = audit.clone();
        let prune = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(15 * 60)).await;
                retention.prune_safely();
            }
        });
        let idle = crate::settings::normalize_settings(&db.app_settings())["connections"]["idleSeconds"]
            .as_u64()
            .unwrap_or(300);
        Self {
            connections: Connections::new(db.clone(), vault, Supervisor::new(emit.clone(), audit.clone(), idle)),
            updates: Updates::new(update_source, &version, emit, restart),
            version,
            db,
            recovery: Mutex::default(),
            audit,
            prune,
        }
    }

    pub fn close_connections(&self) {
        self.connections.supervisor.close_all();
    }

    pub async fn call(&self, channel: &str, mut payload: Value) -> Value {
        let result = match schema::check(channel, &mut payload) {
            None => Err(AppError::new(Category::Unknown, "Unknown IPC channel.")),
            Some(Err(problem)) => Err(AppError {
                cause_message: Some(problem),
                ..AppError::new(Category::Validation, "Invalid IPC payload.")
            }),
            Some(Ok(())) => {
                let payload = Payload(payload);
                if let Some(name) = channel.strip_prefix("cacheg:conn:") {
                    self.connection_request(name, &payload).await
                } else if let Some(name) = channel.strip_prefix("cacheg:keys:") {
                    self.key_request(name, &payload).await
                } else if let Some(name) = channel.strip_prefix("cacheg:console:") {
                    self.console_request(name, &payload).await
                } else {
                    self.local_request(channel.trim_start_matches("cacheg:"), &payload).await
                }
            }
        };
        match result {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(error) => json!({ "ok": false, "error": error.redacted() }),
        }
    }
}

impl Drop for Ipc {
    fn drop(&mut self) {
        self.prune.abort();
        self.close_connections();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::tests::MemoryStore;

    #[tokio::test]
    async fn remembers_exact_value_tabs_in_process_memory_only() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("test.db")).unwrap());
        let new_ipc = || {
            Ipc::new(Config {
                vault: SecretVault::new(db.clone(), Box::<MemoryStore>::default()),
                db: db.clone(),
                emit: Arc::new(|_, _| ()),
                update_source: None,
                restart: Box::new(|| ()),
                version: "0.1.0".into(),
            })
        };
        let ipc = new_ipc();
        let load = "cacheg:workspace:recover";
        let save = "cacheg:workspace:remember";
        let state = json!({
            "tabs": [{
                "id": "value", "connectionId": "profile", "kind": "keys", "title": " exact title ",
                "pinned": true, "target": { "scope": { "kind": "redis", "database": 3 }, "name": "AP8=" },
            }],
            "groups": [{ "ids": ["value"], "active": "value", "weight": 1 }],
            "activeTabId": "value", "sidebarWidth": 260,
        });
        assert_eq!(ipc.call(load, json!({})).await["value"], Value::Null);
        assert_eq!(ipc.call(save, json!({ "state": state })).await["ok"], true);
        let mut draft = state.clone();
        draft["tabs"][0]["editorContent"] = "draft".into();
        assert_eq!(ipc.call(save, json!({ "state": draft })).await["ok"], false);
        assert_eq!(ipc.call(load, json!({})).await["value"], state);
        assert!(db.workspace().unwrap().is_none());
        assert_eq!(new_ipc().call(load, json!({})).await["value"], Value::Null);
    }

    #[tokio::test]
    async fn creates_edits_and_deletes_profiles_without_returning_passwords() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("test.db")).unwrap());
        let store = MemoryStore::default();
        let ipc = Ipc::new(Config {
            vault: SecretVault::new(db.clone(), Box::new(store.clone())),
            db: db.clone(),
            emit: Arc::new(|_, _| ()),
            update_source: None,
            restart: Box::new(|| ()),
            version: "0.1.0".into(),
        });
        let mut draft = json!({
            "name": " Local ", "host": "::1", "port": 6379, "username": "operator",
            "groupId": null, "color": null, "tls": true, "readOnly": true, "serverType": "redis",
            "database": 0, "caFile": null, "tlsInsecure": false, "clusterName": "",
            "secret": { "action": "replace", "password": "private-fake-value" },
        });
        let result = ipc.call("cacheg:conn:create-profile", draft.clone()).await;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["value"]["name"], "Local");
        assert_eq!(result["value"]["hasSecret"], true);
        assert!(!result.to_string().contains("private-fake-value"));
        let id = &result["value"]["id"];
        let key = format!("profile:{}", id.as_str().unwrap());
        let reader = SecretVault::new(db.clone(), Box::new(store));
        assert_eq!(reader.get(&key).unwrap().as_deref(), Some("private-fake-value"));

        draft["id"] = id.clone();
        draft["secret"] = json!({ "action": "keep" });
        draft["port"] = json!(6380);
        assert_eq!(ipc.call("cacheg:conn:update-profile", draft.clone()).await["value"]["port"], 6380);
        assert_eq!(reader.get(&key).unwrap().as_deref(), Some("private-fake-value"));
        draft["secret"] = json!({ "action": "clear" });
        assert_eq!(ipc.call("cacheg:conn:update-profile", draft).await["value"]["hasSecret"], false);
        assert_eq!(reader.get(&key).unwrap(), None);
        assert_eq!(ipc.call("cacheg:conn:delete-profile", json!({ "id": id })).await["ok"], true);
        assert_eq!(ipc.call("cacheg:conn:list-profiles", json!({})).await["value"], json!([]));
    }
}
