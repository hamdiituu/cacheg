use super::*;
use serde_json::{Value, json};

struct TestDatabase {
    _dir: tempfile::TempDir,
    db: Database,
}

impl TestDatabase {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.db")).unwrap();
        Self { _dir: dir, db }
    }
}

impl std::ops::Deref for TestDatabase {
    type Target = Database;
    fn deref(&self) -> &Database {
        &self.db
    }
}

fn profile(id: &str, name: &str) -> ConnectionProfile {
    ConnectionProfile {
        id: id.into(),
        fields: ConnectionFields {
            name: name.into(),
            group_id: None,
            color: None,
            host: "localhost".into(),
            port: 6379,
            server_type: ServerType::Redis,
            ca_file: None,
            tls_insecure: false,
            database: 0,
            cluster_name: String::new(),
            username: "operator".into(),
            tls: true,
            read_only: false,
        },
        has_secret: false,
        created_at: 1,
        updated_at: 1,
    }
}

fn note(name: &str, folder: Value, connection: Value) -> Value {
    json!({ "name": name, "folderId": folder, "connectionId": connection, "tags": ["test"], "text": "local note" })
}

fn audit(id: &str, started: i64, class: &str) -> Map<String, Value> {
    json!({
        "id": id, "startedAt": started, "connectionName": "Dev", "connectionId": "local",
        "category": "connection", "action": "profile.create", "origin": "user",
        "operationClass": class, "summary": "Create cache profile",
    })
    .as_object()
    .unwrap()
    .clone()
}

#[test]
fn creates_schema_with_expected_pragmas() {
    let temp = TestDatabase::new();
    let db = temp.lock();
    let pragma = |name: &str| db.pragma_query_value(None, name, |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(pragma("user_version"), 1);
    assert_eq!(pragma("application_id"), 0x43414348);
    assert_eq!(pragma("foreign_keys"), 1);
    assert_eq!(pragma("busy_timeout"), 5_000);
    assert_eq!(db.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0)).unwrap(), "wal");
    let tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        tables,
        [
            "connection_groups",
            "connection_profiles",
            "operation_audit",
            "saved_folders",
            "saved_items",
            "secrets",
            "settings",
            "workspace_state"
        ]
    );
}

#[test]
fn rejects_corrupt_and_foreign_files() {
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("bad.db");
    std::fs::write(&bad, b"invalid").unwrap();
    assert!(Database::open(&bad).is_err());
    let other = dir.path().join("foreign.db");
    let connection = Connection::open(&other).unwrap();
    connection.pragma_update(None, "user_version", 1).unwrap();
    assert!(Database::open(&other).is_err());
}

#[test]
fn stores_groups_profiles_and_secrets() {
    let db = TestDatabase::new();
    let group =
        ConnectionGroup { id: "g".into(), name: "Group".into(), collapsed: false, sort_order: 0, created_at: 1 };
    db.save_group(&group).unwrap();
    assert_eq!(db.groups().unwrap(), [group]);
    let mut first = profile("a", "A");
    first.fields.group_id = Some("g".into());
    db.save_profile(&first, SecretBlobChange::Replace(vec![1, 2])).unwrap();
    let key = "profile:a";
    assert_eq!(db.secret_blob(key).unwrap(), Some(vec![1, 2]));
    assert!(db.profile("a").unwrap().unwrap().has_secret);
    db.remove_group("g").unwrap();
    first.fields.group_id = None;
    first.has_secret = true;
    assert_eq!(db.profiles().unwrap(), [first.clone()]);
    first.fields.group_id = Some("missing".into());
    assert!(db.save_profile(&first, SecretBlobChange::Replace(vec![9])).is_err());
    assert_eq!(db.secret_blob(key).unwrap(), Some(vec![1, 2]), "failed updates leave the old secret intact");
    db.remove_profile("a").unwrap();
    assert_eq!(db.secret_blob(key).unwrap(), None);
}

#[test]
fn saves_workspace_and_settings() {
    let db = TestDatabase::new();
    let state = json!({ "sidebarWidth": 300, "tabs": [], "groups": [], "activeTabId": null });
    assert!(db.workspace().unwrap().is_none());
    db.save_workspace(&state).unwrap();
    db.set_setting("app", r#"{"theme":"light"}"#).unwrap();
    let reopened = Database::open(&db._dir.path().join("test.db")).unwrap();
    assert_eq!(reopened.workspace().unwrap(), Some(state));
    assert_eq!(reopened.app_settings()["theme"], "light");
}

#[test]
fn pages_filters_summarizes_and_prunes_audit() {
    let db = TestDatabase::new();
    for (id, time, class) in [("a", 10, "connection"), ("b", 20, "write"), ("c", 30, "connection")] {
        db.begin_audit(&audit(id, time, class)).unwrap();
    }
    db.finish_audit("b", 25, &FinishAudit { status: "error", duration_ms: Some(5.0), ..Default::default() }).unwrap();
    assert_eq!(db.mark_running_audits_interrupted(40).unwrap(), 2);
    let found = db.list_audit(&json!({ "text": "cache profile", "status": "interrupted" }), 1, 1).unwrap();
    assert_eq!(found["total"], 2);
    assert_eq!(found["entries"][0]["id"], "a");
    let summary = db.audit_summary(&json!({ "connectionId": "local" }), "hour").unwrap();
    assert_eq!(summary["total"], 3);
    assert_eq!(summary["writes"], 1);
    assert_eq!(summary["connections"], 2);
    assert_eq!(summary["timeline"][0]["errors"], 3);
    assert_eq!(db.prune_audit(1, 2, 50).unwrap(), 1);
    assert_eq!(db.remove_audit("b").unwrap(), 1);
    assert_eq!(db.clear_audit(&json!({ "status": "interrupted" })).unwrap(), 1);
}

#[test]
fn moves_and_deletes_nested_folders() {
    let db = TestDatabase::new();
    db.save_profile(&profile("p", "Profile"), SecretBlobChange::Keep).unwrap();
    let root = db.create_saved_folder(&json!({"name": "Root", "connectionId": null, "parentId": null})).unwrap();
    let child =
        db.create_saved_folder(&json!({"name": "Child", "connectionId": null, "parentId": root["id"]})).unwrap();
    let saved = db.save_item(&note("One", child["id"].clone(), Value::Null)).unwrap();
    assert!(db.save_item(&note("one", child["id"].clone(), Value::Null)).is_err());
    assert!(db.save_item(&note("Other", child["id"].clone(), json!("p"))).is_err());
    assert!(
        db.update_saved_folder(
            &json!({"id": root["id"], "name": "Root", "connectionId": null, "parentId": child["id"]})
        )
        .is_err()
    );
    db.update_saved_folder(&json!({"id": root["id"], "name": "Moved", "connectionId": "p", "parentId": null})).unwrap();
    assert_eq!(db.saved_library().unwrap()["items"][0]["connectionId"], "p");
    let deleted = db.delete_saved_folder(root["id"].as_str().unwrap()).unwrap();
    assert_eq!(deleted["deletedFolderIds"].as_array().unwrap().len(), 2);
    assert_eq!(deleted["deletedItemIds"], json!([saved["id"]]));
    assert_eq!(db.saved_library().unwrap(), json!({"folders": [], "items": []}));
}

#[test]
fn refuses_an_old_development_database_without_changing_it() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("cacheg.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.pragma_update(None, "application_id", migrations::APP_ID).unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    db.execute_batch("CREATE TABLE connection_profiles (id TEXT); INSERT INTO connection_profiles VALUES ('keep-me');")
        .unwrap();
    drop(db);
    let before = std::fs::read(&path).unwrap();
    let error = Database::open(&path).err().unwrap();
    assert!(error.message.contains("predates server types"));
    assert_eq!(std::fs::read(path).unwrap(), before);
}
