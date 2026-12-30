//! Playwright bridge for the real Rust IPC. Each run has an isolated database
//! and a local file key store.
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;

use cacheg_lib::ipc::{Config, Ipc};
use cacheg_lib::storage::Database;
use cacheg_lib::update::Feed;
use cacheg_lib::vault::{KeyStore, SecretVault};
use serde_json::{Value, json};

struct FileKeyStore(PathBuf);

impl KeyStore for FileKeyStore {
    fn load(&self) -> Result<Option<String>, String> {
        match std::fs::read_to_string(&self.0) {
            Ok(key) => Ok(Some(key)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn save(&self, key: &str) -> Result<(), String> {
        std::fs::write(&self.0, key).map_err(|error| error.to_string())
    }
}

fn send(message: Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{message}").and_then(|()| out.flush()).expect("the test reads stdout");
}

#[tokio::main]
async fn main() {
    let directory = std::env::var_os("CACHEG_E2E_USER_DATA").map(PathBuf::from).expect("Set CACHEG_E2E_USER_DATA");
    let directory = directory.canonicalize().expect("E2E data directory must exist");
    let temp = std::env::temp_dir().canonicalize().expect("The temporary directory must exist");
    assert!(
        directory.parent() == Some(temp.as_path())
            && directory.file_name().is_some_and(|name| name.to_string_lossy().starts_with("cacheg-e2e-")),
        "E2E requires a dedicated temporary directory"
    );
    let db = Arc::new(Database::open(&directory.join("cacheg.db")).unwrap());
    let address = std::env::var("CACHEG_E2E_FEED_URL").ok();
    let update_source = Feed::configured(address.as_deref(), &db, directory.clone());
    let ipc = Arc::new(Ipc::new(Config {
        vault: SecretVault::new(db.clone(), Box::new(FileKeyStore(directory.join("cacheg-vault-key")))),
        db,
        update_source,
        emit: Arc::new(|name, payload| send(json!({ "event": name, "payload": payload }))),
        restart: Box::new(|| ()),
        version: env!("CARGO_PKG_VERSION").into(),
    }));
    let (input, mut requests) = tokio::sync::mpsc::channel(64);
    tokio::task::spawn_blocking(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(message) = serde_json::from_str::<Value>(&line)
                && input.blocking_send(message).is_err()
            {
                break;
            }
        }
    });
    let mut active = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = active.join_next(), if !active.is_empty() => {}
            message = requests.recv() => {
                let Some(mut message) = message else { break };
                let ipc = ipc.clone();
                active.spawn(async move {
                    let payload = message["payload"].take();
                    let channel = message["channel"].as_str().unwrap_or_default();
                    let result = ipc.call(channel, payload).await;
                    send(json!({ "id": message["id"], "result": result }));
                });
            }
        }
    }
    ipc.close_connections();
    while active.join_next().await.is_some() {}
}
