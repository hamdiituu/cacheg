//! Integration tests use the same validated IPC dispatcher as the app and a fake vault.
use std::env;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cacheg_lib::connections::writable;
use cacheg_lib::error::Category;
use cacheg_lib::ipc::{Config, Ipc};
use cacheg_lib::storage::Database;
use cacheg_lib::vault::{KeyStore, SecretVault};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const CONNECT: &str = "cacheg:conn:connect";
const DISCONNECT: &str = "cacheg:conn:disconnect";
const TEST: &str = "cacheg:conn:test";
const CREATE: &str = "cacheg:conn:create-profile";
const UPDATE: &str = "cacheg:conn:update-profile";

#[derive(Default)]
struct MemoryKey(Mutex<Option<String>>);

impl KeyStore for MemoryKey {
    fn load(&self) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().clone())
    }

    fn save(&self, key: &str) -> Result<(), String> {
        *self.0.lock().unwrap() = Some(key.into());
        Ok(())
    }
}

struct Fixture {
    directory: tempfile::TempDir,
    ipc: Arc<Ipc>,
    db: Arc<Database>,
    events: Arc<Mutex<Vec<Value>>>,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&directory.path().join("cacheg.db")).unwrap());
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let ipc = Arc::new(Ipc::new(Config {
            db: db.clone(),
            vault: SecretVault::new(db.clone(), Box::<MemoryKey>::default()),
            emit: Arc::new(move |name, payload| {
                captured.lock().unwrap().push(json!({ "event": name, "payload": payload }))
            }),
            update_source: None,
            restart: Box::new(|| ()),
            version: "0.1.0".into(),
        }));
        Self { directory, ipc, db, events }
    }

    async fn ok(&self, channel: &str, payload: Value) -> Value {
        ok(self.ipc.call(channel, payload).await)
    }

    async fn create(&self, draft: Value) -> Value {
        let profile = self.ok(CREATE, draft).await;
        json!({ "id": profile["id"] })
    }

    fn count_state(&self, id: &Value, state: &str) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|entry| {
                entry["event"] == "cacheg:event:connection-state"
                    && entry["payload"]["id"] == id["id"]
                    && entry["payload"]["state"]["status"] == state
            })
            .count()
    }

    async fn wait_state(&self, id: &Value, state: &str) {
        until(|| self.count_state(id, state) != 0).await;
    }
}

#[track_caller]
fn ok(result: Value) -> Value {
    assert_eq!(result["ok"], true, "{result}");
    result["value"].clone()
}

fn expect_error(result: &Value, category: &str) {
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["error"]["category"], category, "{result}");
}

fn draft(kind: &str, address: &str) -> Value {
    let (host, port) = address.rsplit_once(':').unwrap();
    json!({
        "name": "Local fixture", "groupId": null, "color": null, "serverType": kind,
        "host": host, "port": port.parse::<u16>().unwrap(), "username": "", "tls": false, "caFile": null,
        "tlsInsecure": false, "database": 0, "clusterName": if kind == "hazelcast" { "dev" } else { "" },
        "readOnly": false, "secret": { "action": "clear" },
    })
}

fn secret(password: &str) -> Value {
    json!({ "action": "replace", "password": password })
}

fn request(mut fields: Value) -> Value {
    fields["requestId"] = json!(uuid::Uuid::new_v4().to_string());
    fields
}

async fn until(condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(8);
    while !condition() {
        assert!(Instant::now() < deadline, "condition timed out");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn server(key: &str) -> Option<String> {
    env::var(key).ok().or_else(|| {
        eprintln!("SKIP fixture: {key} is unset");
        None
    })
}

#[tokio::test]
async fn real_servers_identify_the_protocol_and_compatible_redis_family() {
    let fixture = Fixture::new();
    for (kind, key) in [
        ("redis", "CACHEG_TEST_REDIS"),
        ("valkey", "CACHEG_TEST_VALKEY"),
        ("memcached", "CACHEG_TEST_MEMCACHED"),
        ("hazelcast", "HAZELCAST_TEST_ADDRESS"),
    ] {
        let Some(address) = server(key) else { continue };
        let fields = draft(kind, &address);
        let test = fixture.ok(TEST, request(fields.clone())).await;
        assert_eq!(test["serverType"], kind, "{test}");
        assert!(test["version"].is_string(), "{test}");
        assert!(test["durationMs"].is_u64(), "{test}");
        let id = fixture.create(fields).await;
        assert_eq!(fixture.ok(CONNECT, id.clone()).await["serverType"], kind);
        fixture.wait_state(&id, "connected").await;
        fixture.ok(DISCONNECT, id.clone()).await;
        fixture.wait_state(&id, "disconnected").await;
        let wrong = match kind {
            "redis" => "valkey",
            "valkey" => "redis",
            "memcached" => "redis",
            _ => continue,
        };
        let reply = fixture.ipc.call(TEST, request(draft(wrong, &address))).await;
        if kind == "memcached" {
            expect_error(&reply, "WrongServerKind");
        } else {
            assert_eq!(ok(reply)["serverType"], kind);
            expect_error(&fixture.ipc.call(TEST, request(draft("memcached", &address))).await, "WrongServerKind");
        }
    }
}

#[tokio::test]
async fn detects_authentication_acl_database_and_tls() {
    let fixture = Fixture::new();
    for (kind, prefix) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(&format!("{prefix}_AUTH")) else { continue };
        let mut fields = draft(kind, &address);
        let expect_test = |fields| async { fixture.ipc.call(TEST, request(fields)).await };
        expect_error(&expect_test(fields.clone()).await, "Authentication");
        fields["secret"] = secret("incorrect-test-password");
        expect_error(&expect_test(fields.clone()).await, "Authentication");
        fields["secret"] = secret(&env::var("CACHEG_TEST_PASSWORD").unwrap());
        fields["database"] = json!(3);
        assert_eq!(ok(expect_test(fields.clone()).await)["serverType"], kind);
        fields["database"] = json!(2_147_483_647);
        expect_error(&expect_test(fields.clone()).await, "Validation");
        fields["username"] = json!("operator");
        fields["database"] = json!(0);
        fields["secret"] = secret(&env::var("CACHEG_TEST_ACL_PASSWORD").unwrap());
        let acl = ok(expect_test(fields.clone()).await);
        assert_eq!(acl["serverType"], kind);
        assert!(acl["version"].is_string(), "{acl}");

        let mut tls = draft(kind, &env::var(format!("{prefix}_TLS")).unwrap());
        tls["tls"] = json!(true);
        expect_error(&expect_test(tls.clone()).await, "Tls");
        tls["caFile"] = json!(env::var("CACHEG_TEST_CA").unwrap());
        assert_eq!(ok(expect_test(tls.clone()).await)["serverType"], kind);
        tls["caFile"] = Value::Null;
        tls["tlsInsecure"] = json!(true);
        assert_eq!(ok(expect_test(tls).await)["serverType"], kind);
    }
    if let Some(address) = server("HAZELCAST_TEST_ADDRESS") {
        let mut fields = draft("hazelcast", &address);
        fields["clusterName"] = json!("wrong-cluster");
        expect_error(&fixture.ipc.call(TEST, request(fields)).await, "WrongClusterName");
    }
}

#[tokio::test]
async fn times_out_and_cancels_shared_connects_and_unsaved_tests() {
    let fixture = Fixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let fields = draft("redis", &address);
    let id = fixture.create(fields.clone()).await;
    let first = tokio::spawn({
        let (ipc, id) = (fixture.ipc.clone(), id.clone());
        async move { ipc.call(CONNECT, id).await }
    });
    let (_silent, _) = listener.accept().await.unwrap();
    let second = tokio::spawn({
        let (ipc, id) = (fixture.ipc.clone(), id.clone());
        async move { ipc.call(CONNECT, id).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(fixture.count_state(&id, "connecting"), 1);
    assert!(tokio::time::timeout(Duration::from_millis(50), listener.accept()).await.is_err());
    fixture.ok(DISCONNECT, id.clone()).await;
    expect_error(&first.await.unwrap(), "Cancelled");
    expect_error(&second.await.unwrap(), "Cancelled");
    assert_eq!(fixture.count_state(&id, "error"), 0);

    let test = request(fields.clone());
    let cancel = json!({ "requestId": test["requestId"] });
    let testing = tokio::spawn({
        let ipc = fixture.ipc.clone();
        async move { ipc.call(TEST, test).await }
    });
    let (_silent, _) = listener.accept().await.unwrap();
    fixture.ok("cacheg:conn:cancel-test", cancel).await;
    expect_error(&testing.await.unwrap(), "Cancelled");

    let result = fixture.ipc.call(TEST, request(fields.clone())).await;
    expect_error(&result, "Timeout");
    assert!(result["error"]["durationMs"].as_u64().unwrap() >= 4_900);
    drop(listener);
    expect_error(&fixture.ipc.call(TEST, request(fields)).await, "Unreachable");
}

async fn restart_command(control: &std::path::Path, command: &str) {
    fs::write(control.with_extension(command), "").unwrap();
    until(|| control.with_extension(format!("{command}-done")).exists()).await;
}

#[tokio::test]
async fn real_connection_limit_edit_delete_idle_and_restart() {
    let Some(control) = server("CACHEG_TEST_RESTART") else { return };
    let kind = env::var("CACHEG_TEST_RESTART_KIND").unwrap();
    let address = env::var(format!("CACHEG_TEST_{}", kind.to_uppercase())).unwrap();
    let fixture = Fixture::new();
    let fields = draft(&kind, &address);
    let mut ids = Vec::new();
    for _ in 0..10 {
        let id = fixture.create(fields.clone()).await;
        fixture.ok(CONNECT, id.clone()).await;
        ids.push(id);
    }
    let extra = fixture.create(fields.clone()).await;
    expect_error(&fixture.ipc.call(CONNECT, extra.clone()).await, "ConnectionLimit");
    let renamed = &ids[0];
    let mut edited = fields.clone();
    edited["id"] = renamed["id"].clone();
    edited["name"] = json!("Renamed");
    fixture.ok(UPDATE, edited.clone()).await;
    assert_eq!(fixture.count_state(renamed, "disconnected"), 0);
    edited["database"] = json!(1);
    fixture.ok(UPDATE, edited).await;
    fixture.wait_state(renamed, "disconnected").await;
    fixture.ok(CONNECT, extra.clone()).await;
    fixture.ok("cacheg:conn:delete-profile", extra.clone()).await;
    fixture.wait_state(&extra, "disconnected").await;

    let control = std::path::Path::new(&control);
    restart_command(control, "stop").await;
    for id in ids.iter().skip(1) {
        fixture.wait_state(id, "error").await;
    }
    restart_command(control, "start").await;
    let id = fixture.create(fields).await;
    fixture.ok(CONNECT, id.clone()).await;
    let mut settings = fixture.ok("cacheg:settings:load", json!({})).await;
    settings["connections"]["idleSeconds"] = json!(1);
    fixture.ok("cacheg:settings:save", json!({ "settings": settings })).await;
    fixture.wait_state(&id, "disconnected").await;
    assert!(fixture.events.lock().unwrap().iter().any(|entry| {
        entry["payload"]["id"] == id["id"]
            && entry["payload"]["state"] == json!({ "status": "disconnected", "idleSeconds": 1 })
    }));
    let id = ids.pop().unwrap();
    fixture.ok(CONNECT, id.clone()).await;
    fixture.ipc.close_connections();
    fixture.wait_state(&id, "disconnected").await;
    expect_error(&fixture.ipc.call(CONNECT, id).await, "Cancelled");
}

struct LogCapture(Mutex<Vec<String>>);
static LOGS: LogCapture = LogCapture(Mutex::new(Vec::new()));

impl log::Log for LogCapture {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }
    fn log(&self, record: &log::Record<'_>) {
        self.0.lock().unwrap().push(record.args().to_string());
    }
    fn flush(&self) {}
}

#[tokio::test]
async fn passwords_do_not_leak_in_ipc_events_audit_logs_or_database_files() {
    let address = env::var("CACHEG_TEST_REDIS_AUTH").or_else(|_| env::var("CACHEG_TEST_VALKEY_AUTH"));
    let Ok(address) = address else {
        eprintln!("SKIP leak test: no authenticated Redis-family server");
        return;
    };
    log::set_logger(&LOGS).unwrap();
    log::set_max_level(log::LevelFilter::Trace);
    let fixture = Fixture::new();
    let password = env::var("CACHEG_TEST_PASSWORD").unwrap();
    let wrong = "cacheg-fixture-Xxc0F-incorrect";
    let mut fields = draft("redis", &address);
    fields["secret"] = secret(&password);
    let saved = fixture.ipc.call(CREATE, fields.clone()).await;
    let id = json!({ "id": ok(saved.clone())["id"] });
    let connected = fixture.ipc.call(CONNECT, id.clone()).await;
    assert_eq!(connected["ok"], true);
    let disconnected = fixture.ipc.call(DISCONNECT, id.clone()).await;
    assert_eq!(disconnected["ok"], true);
    fields["id"] = id["id"].clone();
    fields["secret"] = json!({ "action": "keep" });
    let tested = fixture.ipc.call(TEST, request(fields.clone())).await;
    assert_eq!(tested["ok"], true);
    fields["secret"] = secret(wrong);
    let failed = fixture.ipc.call(TEST, request(fields.clone())).await;
    expect_error(&failed, "Authentication");
    let stored_wrong = fixture.ipc.call(UPDATE, fields).await;
    assert_eq!(stored_wrong["ok"], true);
    let failed_connect = fixture.ipc.call(CONNECT, id.clone()).await;
    expect_error(&failed_connect, "Authentication");
    let audit = fixture.ok("cacheg:audit:list", json!({})).await;
    for (action, status) in [
        ("connection.connect", "success"),
        ("connection.connect", "error"),
        ("connection.disconnect", "success"),
        ("connection.test", "success"),
        ("connection.test", "error"),
    ] {
        assert!(
            audit["entries"].as_array().unwrap().iter().any(|row| row["action"] == action && row["status"] == status)
        );
    }

    let text = json!([
        saved,
        connected,
        disconnected,
        tested,
        failed,
        stored_wrong,
        failed_connect,
        audit,
        *fixture.events.lock().unwrap(),
        *LOGS.0.lock().unwrap()
    ])
    .to_string();
    for forbidden in [password.as_str(), wrong] {
        assert!(!text.contains(forbidden), "credential in an IPC answer, event, log or audit row");
        for file in fs::read_dir(fixture.directory.path()).unwrap() {
            let bytes = fs::read(file.unwrap().path()).unwrap();
            assert!(
                !bytes.windows(forbidden.len()).any(|part| part == forbidden.as_bytes()),
                "plaintext in database file"
            );
        }
    }
}

#[tokio::test]
async fn per_type_validation_clears_old_password_and_read_only_gates_writes() {
    let fixture = Fixture::new();
    let mut fields = draft("redis", "127.0.0.1:6379");
    fields["secret"] = secret("temporary-profile-password");
    fields["readOnly"] = json!(true);
    let id = fixture.create(fields).await;
    let key = id["id"].as_str().unwrap();
    let profile = fixture.db.profile(key).unwrap().unwrap();
    assert!(profile.has_secret);
    assert_eq!(writable(&profile).unwrap_err().category, Category::ReadOnly);

    let mut memcached = draft("memcached", "127.0.0.1:11211");
    memcached["id"] = id["id"].clone();
    memcached["secret"] = json!({ "action": "keep" });
    memcached["tls"] = json!(true);
    expect_error(&fixture.ipc.call(UPDATE, memcached.clone()).await, "Validation");
    memcached["tls"] = json!(false);
    let profile = fixture.ok(UPDATE, memcached).await;
    assert_eq!(profile["hasSecret"], false);
    writable(&fixture.db.profile(key).unwrap().unwrap()).unwrap();
}

#[path = "connections/keys.rs"]
mod keys;

#[path = "connections/values.rs"]
mod values;

#[path = "connections/writes.rs"]
mod writes;

#[path = "connections/console.rs"]
mod console;
