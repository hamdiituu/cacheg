use base64::{Engine, engine::general_purpose::STANDARD};
use cacheg_lib::hazelcast;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

use super::{
    values::{from_base64, redis_client, start},
    *,
};

const WRITE: &str = "cacheg:keys:write";
const NEXT: &str = "cacheg:keys:value-next";

fn text(value: &str) -> Value {
    json!({ "format": "text", "text": value })
}
fn hex(value: &str) -> Value {
    json!({ "format": "hex", "text": value })
}

async fn read(fixture: &Fixture, id: &Value, scope: &Value, key: &[u8]) -> (Value, Value) {
    let session = start(fixture, id, scope.clone(), key, true, None).await;
    let page = fixture.ok(NEXT, session.clone()).await;
    (session, page)
}

async fn write(fixture: &Fixture, session: &Value, input: Value) -> Value {
    let mut call = input;
    call["id"] = session["id"].clone();
    call["requestId"] = session["requestId"].clone();
    fixture.ipc.call(WRITE, call).await
}

async fn create_key(fixture: &Fixture, id: &Value, scope: &Value, key: &[u8], mut input: Value) -> Value {
    input["action"] = "create".into();
    input["name"] = STANDARD.encode(key).into();
    input["scope"] = scope.clone();
    write(fixture, &request(id.clone()), input).await
}

#[tokio::test]
async fn real_redis_and_valkey_writes_keep_expiry_and_guard_all_collection_types() {
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let id = fixture.create(draft(kind, &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let mut other = redis_client(&address).await;
        let scope = json!({"kind":"redis","database":9});
        redis::cmd("SELECT").arg(9).exec_async(&mut other).await.unwrap();
        for (ty, member, value, edit, add) in [
            ("string", Value::Null, hex("ff 00 0d 0a"), json!({"value": hex("fe 0a")}), Value::Null),
            (
                "hash",
                text("field"),
                hex("ff 00"),
                json!({"value": hex("fe 0a")}),
                json!({"member": text("other"), "value": text("second")}),
            ),
            ("list", Value::Null, hex("ff 00"), json!({"value": hex("fe 0a")}), json!({"value": text("second")})),
            ("set", hex("ff 00"), Value::Null, json!({"member": hex("fe 0a")}), json!({"member": text("second")})),
            (
                "zset",
                hex("ff 00"),
                Value::Null,
                json!({"member": hex("fe 0a"), "score": "3.125"}),
                json!({"member": text("second"), "score": "4"}),
            ),
        ] {
            let key = format!("write-{ty}");
            let name = key.as_bytes();
            let created = json!({"kind":ty,"member":member,"value":value,"score":"1.5","ttl":"240000"});
            // Omit irrelevant optional fields instead of sending null through IPC.
            let mut created = created.as_object().unwrap().clone();
            created.retain(|_, value| !value.is_null());
            let created = Value::Object(created);
            ok(create_key(&fixture, &id, &scope, name, created.clone()).await);
            expect_error(&create_key(&fixture, &id, &scope, name, created).await, "Conflict");
            let at: i64 = redis::cmd("PEXPIRETIME").arg(name).query_async(&mut other).await.unwrap();
            let field_at = if ty == "hash" {
                redis::cmd("HPEXPIRE")
                    .arg(name)
                    .arg(120000)
                    .arg("FIELDS")
                    .arg(1)
                    .arg("field")
                    .exec_async(&mut other)
                    .await
                    .unwrap();
                let at: Vec<i64> = redis::cmd("HPEXPIRETIME")
                    .arg(name)
                    .arg("FIELDS")
                    .arg(1)
                    .arg("field")
                    .query_async(&mut other)
                    .await
                    .unwrap();
                at
            } else {
                Vec::new()
            };
            let (session, page) = read(&fixture, &id, &scope, name).await;
            assert_eq!(page["writable"], true);
            assert_eq!(page["metadata"]["ttl"]["millis"], at);
            let mut edit = edit;
            edit["kind"] = ty.into();
            edit["action"] = if ty == "string" { "save" } else { "saveItem" }.into();
            if ty != "string" {
                edit["target"] = "0".into();
            }
            ok(write(&fixture, &session, edit).await);
            let (session, page) = read(&fixture, &id, &scope, name).await;
            assert_eq!(page["metadata"]["ttl"]["millis"], at);
            let value = match ty {
                "string" => &page["single"]["bytes"],
                "hash" | "list" => &page["rows"][0][1]["value"],
                _ => &page["rows"][0][0]["value"],
            };
            assert_eq!(from_base64(value), b"\xfe\n");
            if ty == "hash" {
                let saved: Vec<i64> = redis::cmd("HPEXPIRETIME")
                    .arg(name)
                    .arg("FIELDS")
                    .arg(1)
                    .arg("field")
                    .query_async(&mut other)
                    .await
                    .unwrap();
                assert_eq!(saved, field_at);
            }
            if ty == "zset" {
                assert_eq!(page["rows"][0][1]["value"], "3.125");
            }
            if !add.is_null() {
                let mut add = add;
                add["kind"] = ty.into();
                add["action"] = "addItem".into();
                ok(write(&fixture, &session, add).await);
                let (session, page) = read(&fixture, &id, &scope, name).await;
                assert_eq!(page["rows"].as_array().unwrap().len(), 2);
                if ty == "list" {
                    redis::cmd("LPUSH").arg(name).arg("moved").exec_async(&mut other).await.unwrap();
                    expect_error(
                        &write(&fixture, &session, json!({"kind":ty,"action":"deleteItem","target":"0"})).await,
                        "Conflict",
                    );
                }
                let (session, _) = read(&fixture, &id, &scope, name).await;
                ok(write(&fixture, &session, json!({"kind":ty,"action":"deleteItem","target":"0"})).await);
                let (_, updated) = read(&fixture, &id, &scope, name).await;
                assert_eq!(updated["metadata"]["ttl"]["millis"], at);
            }
            let (session, _) = read(&fixture, &id, &scope, name).await;
            ok(write(&fixture, &session, json!({"kind":ty,"action":"ttl","ttl":"persist"})).await);
            let (session, page) = read(&fixture, &id, &scope, name).await;
            assert_eq!(page["metadata"]["ttl"]["state"], "persistent");
            redis::cmd("DEL").arg(name).exec_async(&mut other).await.unwrap();
            expect_error(&write(&fixture, &session, json!({"kind":ty,"action":"delete"})).await, "Conflict");
        }
        let (_, activity) = read(&fixture, &id, &scope, b"write-string").await;
        assert_eq!(activity["status"], "missing");
        let entries = fixture.ok("cacheg:audit:list", json!({"filter":{"action":"key.save"}})).await;
        assert!(!entries.to_string().contains("fe 0a"));
    }
}

async fn mem_set(address: &str, key: &str, value: &str) {
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream.write_all(format!("set {key} 397 240 {}\r\n{value}\r\n", value.len()).as_bytes()).await.unwrap();
    let mut reply = [0; 8];
    stream.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"STORED\r\n");
}

#[tokio::test]
async fn real_memcached_cas_preserves_flags_exact_expiry_and_bytes() {
    let Some(address) = server("CACHEG_TEST_MEMCACHED") else { return };
    let fixture = Fixture::new();
    let id = fixture.create(draft("memcached", &address)).await;
    fixture.ok(CONNECT, id.clone()).await;
    let scope = json!({"kind":"memcached"});
    let key = b"write-item";
    mem_set(&address, "write-item", "original").await;
    let (session, first) = read(&fixture, &id, &scope, key).await;
    assert_eq!(first["metadata"]["ttl"]["state"], "expiresAt");
    assert_eq!(first["single"]["flags"], "397");
    ok(write(&fixture, &session, json!({"kind":"item","action":"save","value":hex("00 ff 0d 0a")})).await);
    let (session, second) = read(&fixture, &id, &scope, key).await;
    assert_eq!(second["metadata"]["ttl"], first["metadata"]["ttl"]);
    assert_eq!(second["single"]["flags"], "397");
    assert_eq!(from_base64(&second["single"]["bytes"]), b"\0\xff\r\n");
    mem_set(&address, "write-item", "changed elsewhere").await;
    expect_error(&write(&fixture, &session, json!({"kind":"item","action":"delete"})).await, "Conflict");
    let (session, _) = read(&fixture, &id, &scope, key).await;
    let mut competitor = TcpStream::connect(&address).await.unwrap();
    competitor.write_all(b"touch write-item 360\r\n").await.unwrap();
    let mut touched = [0; 9];
    competitor.read_exact(&mut touched).await.unwrap();
    assert_eq!(&touched, b"TOUCHED\r\n");
    expect_error(&write(&fixture, &session, json!({"kind":"item","action":"ttl","ttl":"persist"})).await, "Conflict");
    let (session, _) = read(&fixture, &id, &scope, key).await;
    ok(write(&fixture, &session, json!({"kind":"item","action":"ttl","ttl":"persist"})).await);
    let (session, third) = read(&fixture, &id, &scope, key).await;
    assert_eq!(third["metadata"]["ttl"]["state"], "persistent");
    assert_eq!(third["single"]["flags"], "397");
    ok(write(&fixture, &session, json!({"kind":"item","action":"delete"})).await);
    assert_eq!(read(&fixture, &id, &scope, key).await.1["status"], "missing");

    let binary_name = b"write\0\xff";
    let item =
        json!({"kind":"item","ttl":"2592001","value":{"format":"json","text":"{ \"number\": 9007199254740993 }"}});
    ok(create_key(&fixture, &id, &scope, binary_name, item.clone()).await);
    expect_error(&create_key(&fixture, &id, &scope, binary_name, item).await, "Conflict");
    let (session, page) = read(&fixture, &id, &scope, binary_name).await;
    assert_eq!(from_base64(&page["single"]["bytes"]), b"{ \"number\": 9007199254740993 }");
    ok(write(&fixture, &session, json!({"kind":"item","action":"delete"})).await);

    mem_set(&address, "write-item", "disappears").await;
    let (session, _) = read(&fixture, &id, &scope, key).await;
    competitor.write_all(b"delete write-item\r\n").await.unwrap();
    let mut deleted = [0; 9];
    competitor.read_exact(&mut deleted).await.unwrap();
    assert_eq!(&deleted, b"DELETED\r\n");
    expect_error(
        &write(&fixture, &session, json!({"kind":"item","action":"save","value":text("no resurrection")})).await,
        "Conflict",
    );
}

#[tokio::test]
async fn real_hazelcast_conditional_edits_preserve_serializers_and_observe_expiry() {
    let Some(address) = server("HAZELCAST_TEST_ADDRESS") else { return };
    let fixture = Fixture::new();
    let id = fixture.create(draft("hazelcast", &address)).await;
    fixture.ok(CONNECT, id.clone()).await;
    let map = format!("write-test-{}", uuid::Uuid::new_v4());
    let scope = json!({"kind":"hazelcast","map":map});
    let mut other = hazelcast::Client::connect(&address, "dev").await.unwrap();
    for (kind, first, second) in [
        ("string", "first", "second"),
        ("boolean", "true", "false"),
        ("byte", "-12", "127"),
        ("short", "1024", "-1234"),
        ("integer", "-2147483648", "2147483647"),
        ("long", "9007199254740993", "9223372036854775807"),
        ("float", "1.125", "2.5"),
        ("double", "1.25", "-2.125"),
        ("biginteger", "9007199254740993123", "-9223372036854775809"),
        ("bigdecimal", "12e-3", "-1234500e-6"),
        ("json", "{\"x\":0}", "{ \"x\": 9007199254740993 }"),
    ] {
        let input = json!({"kind":kind,"ttl":"180000","value":text(first)});
        let created = ok(create_key(&fixture, &id, &scope, kind.as_bytes(), input.clone()).await);
        expect_error(&create_key(&fixture, &id, &scope, kind.as_bytes(), input).await, "Conflict");
        let key = from_base64(&created["name"]);
        let (session, one) = read(&fixture, &id, &scope, &key).await;
        assert_eq!(one["single"]["decoded"], first);
        let value = json!({"kind":kind,"action":"save","value":text(second)});
        ok(write(&fixture, &session, value).await);
        let (session, two) = read(&fixture, &id, &scope, &key).await;
        assert_eq!(two["metadata"]["kind"], one["metadata"]["kind"]);
        assert_eq!(two["single"]["decoded"], second);
        assert_eq!(two["metadata"]["ttl"]["state"], "expiresAt");
        let old_at = one["metadata"]["ttl"]["millis"].as_i64().unwrap();
        let new_at = two["metadata"]["ttl"]["millis"].as_i64().unwrap();
        assert!(old_at.abs_diff(new_at) < 15_000, "restored expiry should stay near the original server deadline");
        let key_data = hazelcast::Data::from_bytes(key.clone()).unwrap();
        other
            .set(&map, &key_data, &hazelcast::Value::String("changed elsewhere".into()), Duration::ZERO)
            .await
            .unwrap();
        expect_error(&write(&fixture, &session, json!({"kind":kind,"action":"delete"})).await, "Conflict");
        let (session, _) = read(&fixture, &id, &scope, &key).await;
        ok(write(&fixture, &session, json!({"kind":"string","action":"ttl","ttl":"248000"})).await);
        let (session, expires) = read(&fixture, &id, &scope, &key).await;
        assert_eq!(expires["metadata"]["ttl"]["state"], "expiresAt");
        ok(write(&fixture, &session, json!({"kind":"string","action":"ttl","ttl":"persist"})).await);
        let (session, persisted) = read(&fixture, &id, &scope, &key).await;
        assert_eq!(persisted["metadata"]["ttl"]["state"], "persistent");
        ok(write(&fixture, &session, json!({"kind":"string","action":"delete"})).await);
        assert_eq!(read(&fixture, &id, &scope, &key).await.1["status"], "missing");
    }
    let stored =
        ok(create_key(&fixture, &id, &scope, b"vanishing", json!({"kind":"string","value":text("old")})).await);
    let key = hazelcast::Data::from_bytes(from_base64(&stored["name"])).unwrap();
    let (session, _) = read(&fixture, &id, &scope, key.as_bytes()).await;
    other.delete(&map, &key).await.unwrap();
    expect_error(
        &write(&fixture, &session, json!({"kind":"string","action":"save","value":text("no resurrection")})).await,
        "Conflict",
    );
    other.destroy_map(&map).await.unwrap();

    let raw_scope = json!({"kind":"hazelcast","map":format!("{}-values", env::var("HAZELCAST_FIXTURE_MAP").unwrap())});
    let raw = hazelcast::Value::String("raw".into()).encode().unwrap();
    let (session, page) = read(&fixture, &id, &raw_scope, raw.as_bytes()).await;
    assert_eq!(page["writable"], false);
    assert!(from_base64(&page["single"]["bytes"]).ends_with(b"\0\xff\r\n"));
    expect_error(
        &write(&fixture, &session, json!({"kind":"string","action":"save","value":text("blocked")})).await,
        "Conflict",
    );
}

pub(super) struct WriteRelay {
    pub(super) address: String,
    pub(super) count: Arc<std::sync::atomic::AtomicUsize>,
    pub(super) cut: Arc<std::sync::atomic::AtomicBool>,
    pub(super) any_write: Arc<std::sync::atomic::AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl WriteRelay {
    pub(super) async fn new(target: String, signature: &'static [u8], other_writes: &'static [&'static [u8]]) -> Self {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let count = Arc::new(AtomicUsize::new(0));
        let cut = Arc::new(AtomicBool::new(false));
        let any_write = Arc::new(AtomicBool::new(false));
        let observed = any_write.clone();
        let width = other_writes.iter().map(|bytes| bytes.len()).chain([signature.len()]).max().unwrap();
        let received = count.clone();
        let armed = cut.clone();
        let task = tokio::spawn(async move {
            let mut peers = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    result = listener.accept() => {
                        let Ok((mut downstream, _)) = result else { break };
                        let (target, received, armed, observed) = (target.clone(), received.clone(), armed.clone(), observed.clone());
                        peers.spawn(async move {
                            let Ok(mut upstream) = TcpStream::connect(target).await else { return };
                            let (mut client_in, mut client_out) = downstream.split();
                            let (mut server_in, mut server_out) = upstream.split();
                            let mut forward = [0u8; 32 * 1024];
                            let mut backward = [0u8; 32 * 1024];
                            let mut tail = Vec::new();
                            loop {
                                tokio::select! {
                                    read = client_in.read(&mut forward) => {
                                        let Ok(len @ 1..) = read else { break };
                                        tail.extend_from_slice(&forward[..len]);
                                        let write = tail.windows(signature.len()).any(|bytes| bytes == signature);
                                        if server_out.write_all(&forward[..len]).await.is_err() { break; }
                                        if write || other_writes.iter().any(|pattern| tail.windows(pattern.len()).any(|bytes| bytes == *pattern)) {
                                            observed.store(true, Ordering::Relaxed);
                                        }
                                        if write {
                                            received.fetch_add(1, Ordering::Relaxed);
                                            if armed.swap(false, Ordering::Relaxed) { break; }
                                            tail.clear();
                                        } else if tail.len() >= width {
                                            tail.drain(..tail.len() - width + 1);
                                        }
                                    }
                                    read = server_in.read(&mut backward) => {
                                        let Ok(len @ 1..) = read else { break };
                                        if client_out.write_all(&backward[..len]).await.is_err() { break; }
                                    }
                                }
                            }
                        });
                    }
                    _ = peers.join_next(), if !peers.is_empty() => {},
                }
            }
        });
        Self { address, count, cut, any_write, task }
    }
}

impl Drop for WriteRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tokio::test]
async fn real_servers_receive_no_read_only_write_and_a_lost_reply_is_never_retried() {
    use std::sync::atomic::Ordering;
    for (kind, setting, signature) in [
        ("redis", "CACHEG_TEST_REDIS", b"\r\n$4\r\nEXEC\r\n".as_slice()),
        ("valkey", "CACHEG_TEST_VALKEY", b"\r\n$4\r\nEXEC\r\n".as_slice()),
        ("memcached", "CACHEG_TEST_MEMCACHED", b"\x80\x03\x00\x0a\x08\x00\x00\x00".as_slice()),
        ("hazelcast", "HAZELCAST_TEST_ADDRESS", b"\x00\x05\x01\x00".as_slice()),
    ] {
        let Some(address) = server(setting) else { continue };
        let other_writes: &[&[u8]] = match kind {
            "memcached" => &[b"\x80\x02\x00", b"\x80\x04\x00", b"cas "],
            "hazelcast" => &[
                b"\x00\xc0\x00\x08\x01\x00",
                b"\x00\xc0\x00\x0e\x01\x00",
                b"\x00\xc0\x00\x11\x01\x00",
                b"\x00\xc0\x00\x43\x01\x00",
            ],
            _ => &[b"\r\n$4\r\nEVAL\r\n", b"\r\n$5\r\nMULTI\r\n", b"\r\n$5\r\nWATCH\r\n"],
        };
        let relay = WriteRelay::new(address.clone(), signature, other_writes).await;
        let fixture = Fixture::new();
        let name = b"relay-loss";
        let map = format!("relay-{}", uuid::Uuid::new_v4());
        let (scope, ty) = match kind {
            "memcached" => (json!({"kind":kind}), "item"),
            "hazelcast" => (json!({"kind":kind,"map":map}), "string"),
            _ => (json!({"kind":"redis","database":11}), "string"),
        };
        let direct = fixture.create(draft(kind, &address)).await;
        fixture.ok(CONNECT, direct.clone()).await;
        let created = ok(create_key(&fixture, &direct, &scope, name, json!({"kind":ty,"value":text("before")})).await);
        let name = from_base64(&created["name"]);
        let mut profile = draft(kind, &relay.address);
        profile["readOnly"] = true.into();
        let read_only = fixture.create(profile).await;
        fixture.ok(CONNECT, read_only.clone()).await;
        let (read_only_session, _) = read(&fixture, &read_only, &scope, &name).await;
        for action in ["save", "delete", "ttl", "addItem", "saveItem", "deleteItem"] {
            expect_error(
                &write(&fixture, &read_only_session, json!({"kind":ty,"action":action,"value":text("blocked")})).await,
                "ReadOnly",
            );
        }
        expect_error(
            &create_key(&fixture, &read_only, &scope, b"new", json!({"kind":ty,"value":text("blocked")})).await,
            "ReadOnly",
        );
        assert!(!relay.any_write.load(Ordering::Relaxed));

        let id = fixture.create(draft(kind, &relay.address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let (session, _) = read(&fixture, &id, &scope, &name).await;
        relay.cut.store(true, Ordering::Relaxed);
        expect_error(
            &write(&fixture, &session, json!({"kind":ty,"action":"save","value":text("submitted")})).await,
            "UnknownWriteOutcome",
        );
        assert!(!relay.cut.load(Ordering::Relaxed));
        let (_, page) = read(&fixture, &id, &scope, &name).await;
        assert_eq!(page["status"], "ready");
        assert_eq!(relay.count.load(Ordering::Relaxed), 1);
        if kind == "hazelcast" {
            hazelcast::Client::connect(&address, "dev").await.unwrap().destroy_map(&map).await.unwrap();
        }
    }
}

#[tokio::test]
async fn real_redis_and_valkey_refuse_acl_restricted_writes_and_memcached_keeps_an_item_after_size_refusal() {
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS_AUTH"), ("valkey", "CACHEG_TEST_VALKEY_AUTH")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let password = env::var("CACHEG_TEST_PASSWORD").unwrap();
        let mut admin = redis::Client::open(format!("redis://default:{password}@{address}"))
            .unwrap()
            .get_multiplexed_async_connection()
            .await
            .unwrap();
        redis::cmd("SET").arg("write-permission").arg("stored").exec_async(&mut admin).await.unwrap();
        let mut fields = draft(kind, &address);
        fields["username"] = "write-reader".into();
        fields["secret"] = secret(&env::var("CACHEG_TEST_ACL_PASSWORD").unwrap());
        let id = fixture.create(fields).await;
        fixture.ok(CONNECT, id.clone()).await;
        let (session, page) = read(&fixture, &id, &json!({"kind":"redis","database":0}), b"write-permission").await;
        assert_eq!(page["writable"], true);
        expect_error(
            &write(&fixture, &session, json!({"kind":"string","action":"save","value":text("blocked")})).await,
            "PermissionDenied",
        );
        let value: String = redis::cmd("GET").arg("write-permission").query_async(&mut admin).await.unwrap();
        assert_eq!(value, "stored");
    }
    if let Some(address) = server("CACHEG_TEST_MEMCACHED") {
        let fixture = Fixture::new();
        let id = fixture.create(draft("memcached", &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        mem_set(&address, "write-oversize", "keep").await;
        let scope = json!({"kind":"memcached"});
        let (session, original) = read(&fixture, &id, &scope, b"write-oversize").await;
        expect_error(
            &write(&fixture, &session, json!({"kind":"item","action":"save","value":text(&"v".repeat(1_100_000))}))
                .await,
            "ValueTooLarge",
        );
        let (_, updated) = read(&fixture, &id, &scope, b"write-oversize").await;
        assert_eq!(original["single"], updated["single"]);
        assert_eq!(original["metadata"]["ttl"], updated["metadata"]["ttl"]);
    }
}

#[tokio::test]
async fn ascii_only_memcached_checks_cas_and_preserves_the_item_on_refusal() {
    let Some(address) = server("CACHEG_TEST_MEMCACHED_ASCII") else { return };
    let fixture = Fixture::new();
    let id = fixture.create(draft("memcached", &address)).await;
    fixture.ok(CONNECT, id.clone()).await;
    let scope = json!({"kind":"memcached"});
    let key = b"ascii-write";
    let create = json!({"kind":"item","ttl":"2592001","value":text("first")});
    ok(create_key(&fixture, &id, &scope, key, create.clone()).await);
    expect_error(&create_key(&fixture, &id, &scope, key, create.clone()).await, "Conflict");
    expect_error(&create_key(&fixture, &id, &scope, b"binary\0", create).await, "Validation");

    mem_set(&address, "ascii-write", "original").await;
    let (session, original) = read(&fixture, &id, &scope, key).await;
    ok(write(&fixture, &session, json!({"kind":"item","action":"save","value":hex("00 ff")})).await);
    let (session, replaced) = read(&fixture, &id, &scope, key).await;
    assert_eq!(replaced["metadata"]["ttl"], original["metadata"]["ttl"]);
    assert_eq!(replaced["single"]["flags"], original["single"]["flags"]);
    assert_eq!(from_base64(&replaced["single"]["bytes"]), [0, 255]);
    expect_error(
        &write(&fixture, &session, json!({"kind":"item","action":"save","value":hex(&"78".repeat(1_100_000))})).await,
        "ValueTooLarge",
    );
    let (session, after) = read(&fixture, &id, &scope, key).await;
    assert_eq!(after["single"], replaced["single"]);
    assert_eq!(after["metadata"]["ttl"], original["metadata"]["ttl"]);
    mem_set(&address, "ascii-write", "external edit").await;
    expect_error(&write(&fixture, &session, json!({"kind":"item","action":"delete"})).await, "Conflict");
    let (session, _) = read(&fixture, &id, &scope, key).await;
    ok(write(&fixture, &session, json!({"kind":"item","action":"ttl","ttl":"persist"})).await);
    let (session, current) = read(&fixture, &id, &scope, key).await;
    assert_eq!(current["metadata"]["ttl"]["state"], "persistent");
    ok(write(&fixture, &session, json!({"kind":"item","action":"delete"})).await);
    assert_eq!(read(&fixture, &id, &scope, key).await.1["status"], "missing");
}

#[tokio::test]
async fn redis_62_acl_check_stand_in_applies_all_changes_or_leaves_the_key_intact() {
    let Some(address) = server("CACHEG_TEST_REDIS_AUTH") else { return };
    let password = env::var("CACHEG_TEST_PASSWORD").unwrap();
    let mut admin = redis::Client::open(format!("redis://default:{password}@{address}"))
        .unwrap()
        .get_multiplexed_async_connection()
        .await
        .unwrap();
    let password = env::var("CACHEG_TEST_ACL_PASSWORD").unwrap();
    let writer = redis::Client::open(format!("redis://legacy-writer:{password}@{address}")).unwrap();
    let script = include_str!("../../src/keys/values/write.lua");
    let no_acl_check = script.replacen("local acl_check = redis.acl_check_cmd", "local acl_check = nil", 1);
    assert_ne!(script, no_acl_check);
    for (key, action, kind, member, body, score, ttl, old, expected, marker, denied, setup, check, before, after) in [
        (
            "legacy-create",
            "create",
            "hash",
            "field",
            "value",
            "",
            "120000",
            "",
            "",
            "",
            "pexpire",
            vec!["DEL", "legacy-create"],
            vec!["HGETALL", "legacy-create"],
            vec![],
            vec!["field", "value"],
        ),
        (
            "legacy-list",
            "remove",
            "list",
            "",
            "",
            "",
            "0",
            "0",
            "first",
            "absent",
            "lrem",
            vec!["RPUSH", "legacy-list", "first", "second"],
            vec!["LRANGE", "legacy-list", "0", "-1"],
            vec!["first", "second"],
            vec!["second"],
        ),
        (
            "legacy-set",
            "edit",
            "set",
            "after",
            "",
            "",
            "0",
            "before",
            "",
            "",
            "srem",
            vec!["SADD", "legacy-set", "before"],
            vec!["SMEMBERS", "legacy-set"],
            vec!["before"],
            vec!["after"],
        ),
        (
            "legacy-zset",
            "edit",
            "zset",
            "after",
            "",
            "9",
            "0",
            "before",
            "1",
            "",
            "zrem",
            vec!["ZADD", "legacy-zset", "1", "before"],
            vec!["ZRANGE", "legacy-zset", "0", "-1", "WITHSCORES"],
            vec!["before", "1"],
            vec!["after", "9"],
        ),
    ] {
        redis::cmd("DEL").arg(key).exec_async(&mut admin).await.unwrap();
        redis::cmd(setup[0]).arg(&setup[1..]).exec_async(&mut admin).await.unwrap();
        redis::cmd("ACL")
            .arg("SETUSER")
            .arg("legacy-writer")
            .arg("reset")
            .arg("on")
            .arg(format!(">{password}"))
            .arg("~legacy-*")
            .arg("+@all")
            .arg(format!("-{denied}"))
            .exec_async(&mut admin)
            .await
            .unwrap();
        let mut connection = writer.get_multiplexed_async_connection().await.unwrap();
        let mut command = redis::cmd("EVAL");
        command
            .arg(&no_acl_check)
            .arg(1)
            .arg(key)
            .arg(&[action, kind, member, body, score, ttl, old, expected, marker][..]);
        let refusal = command.query_async::<i64>(&mut connection).await.unwrap_err();
        assert!(refusal.to_string().contains("ACL"));
        assert_eq!(redis::cmd(check[0]).arg(&check[1..]).query_async::<Vec<String>>(&mut admin).await.unwrap(), before);

        redis::cmd("ACL")
            .arg("SETUSER")
            .arg("legacy-writer")
            .arg(format!("+{denied}"))
            .exec_async(&mut admin)
            .await
            .unwrap();
        assert_eq!(command.query_async::<i64>(&mut connection).await.unwrap(), 1);
        assert_eq!(redis::cmd(check[0]).arg(&check[1..]).query_async::<Vec<String>>(&mut admin).await.unwrap(), after);
        if action == "create" {
            assert!(redis::cmd("PTTL").arg(key).query_async::<i64>(&mut admin).await.unwrap() > 0);
        }
    }
}

#[tokio::test]
async fn real_redis_and_valkey_create_several_items_together_and_append_stream_entries() {
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let id = fixture.create(draft(kind, &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let mut other = redis_client(&address).await;
        redis::cmd("SELECT").arg(8).exec_async(&mut other).await.unwrap();
        redis::cmd("FLUSHDB").exec_async(&mut other).await.unwrap();
        let scope = json!({"kind":"redis","database":8});
        let one = hex("ff 00 0d 0a");
        for (ty, items, check, expected) in [
            ("hash", json!([{"member":text("a"),"value":one},{"member":one,"value":text("")}]), vec!["HLEN"], 2),
            ("list", json!([{"value":text("same")},{"value":one},{"value":text("same")}]), vec!["LLEN"], 3),
            ("set", json!([{"member":text("a")},{"member":one}]), vec!["SCARD"], 2),
            ("zset", json!([{"member":text("a"),"score":"-inf"},{"member":one,"score":"1.5"}]), vec!["ZCARD"], 2),
            (
                "stream",
                json!([
                    {"id":"5-1","member":text("a"),"value":one}, {"member":text("a"),"value":text("twice")},
                    {"id":"5-2","member":one,"value":text("")},
                ]),
                vec!["XLEN"],
                2,
            ),
        ] {
            let key = format!("items-{ty}");
            let input = json!({"kind":ty,"items":items,"ttl":"240000"});
            ok(create_key(&fixture, &id, &scope, key.as_bytes(), input.clone()).await);
            expect_error(&create_key(&fixture, &id, &scope, key.as_bytes(), input).await, "Conflict");
            let count: i64 = redis::cmd(check[0]).arg(&key).query_async(&mut other).await.unwrap();
            assert_eq!(count, expected, "{ty}");
            let left: i64 = redis::cmd("PTTL").arg(&key).query_async(&mut other).await.unwrap();
            assert!((1..=240_000).contains(&left));
            let (_, page) = read(&fixture, &id, &scope, key.as_bytes()).await;
            assert_eq!(page["writable"], true);
            assert_eq!(page["rows"].as_array().unwrap().len() as i64, expected);
        }

        let (_, page) = read(&fixture, &id, &scope, b"items-list").await;
        assert_eq!(from_base64(&page["rows"][1][1]["value"]), b"\xff\0\r\n");
        let (_, page) = read(&fixture, &id, &scope, b"items-stream").await;
        assert_eq!(from_base64(&page["rows"][0][0]["value"]), b"5-1");
        assert_eq!(page["rows"][0][1]["value"].as_array().unwrap().len(), 2);

        // An append neither conflicts with a busy stream nor accepts an old ID.
        let entry =
            |id: &str| json!({"kind":"stream","action":"addItem","items":[{"id":id,"member":text("f"),"value":one}]});
        for (id_text, error) in [("*", None), ("5-2", Some("Validation")), ("18446744073709551615-3", None)] {
            let (session, _) = read(&fixture, &id, &scope, b"items-stream").await;
            redis::cmd("XADD").arg("items-stream").arg("*").arg("x").arg("y").exec_async(&mut other).await.unwrap();
            let result = write(&fixture, &session, entry(id_text)).await;
            match error {
                Some(category) => expect_error(&result, category),
                None => drop(ok(result)),
            }
        }
        let count: i64 = redis::cmd("XLEN").arg("items-stream").query_async(&mut other).await.unwrap();
        assert_eq!(count, 7);
        for refused in [
            json!({"kind":"stream","action":"saveItem","target":"0","value":text("no")}),
            json!({"kind":"stream","action":"deleteItem","target":"0"}),
        ] {
            let (session, _) = read(&fixture, &id, &scope, b"items-stream").await;
            assert_eq!(write(&fixture, &session, refused).await["ok"], false);
        }
        let (session, _) = read(&fixture, &id, &scope, b"items-stream").await;
        ok(write(&fixture, &session, json!({"kind":"stream","action":"ttl","ttl":"persist"})).await);
        let (session, _) = read(&fixture, &id, &scope, b"items-stream").await;
        ok(write(&fixture, &session, json!({"kind":"stream","action":"delete"})).await);

        let many = |count| (0..count).map(|index| json!({"value":text(&index.to_string())})).collect::<Vec<_>>();
        ok(create_key(&fixture, &id, &scope, b"full", json!({"kind":"list","items":many(200)})).await);
        for (ty, items) in [
            ("list", json!(many(201))),
            ("hash", json!([{"member":text("a"),"value":one},{"member":hex("61"),"value":text("b")}])),
            ("set", json!([{"member":text("a")},{"member":text("a")}])),
            ("zset", json!([{"member":text("a"),"score":"1"},{"member":text("b"),"score":"nan"}])),
            ("stream", json!([{"member":text("a"),"value":one}])),
            (
                "stream",
                json!([{"id":"5-1","member":text("a"),"value":one},{"id":"5-1","member":text("a"),"value":one}]),
            ),
            ("stream", json!([{"id":"*","member":text("a"),"value":one},{"id":"5-1","member":text("a"),"value":one}])),
            ("stream", json!([{"id":"0-0","member":text("a"),"value":one}])),
            ("stream", json!([{"id":"5-+1","member":text("a"),"value":one}])),
            ("list", json!([{"id":"5-1","value":one}])),
            ("string", json!([{"value":one}])),
        ] {
            let result = create_key(&fixture, &id, &scope, b"refused", json!({"kind":ty,"items":items})).await;
            expect_error(&result, "Validation");
        }
        let exists: i64 = redis::cmd("EXISTS").arg("refused").query_async(&mut other).await.unwrap();
        assert_eq!(exists, 0);

        // Neither server has the JSON type here, so a request for it leaves nothing behind.
        let result = create_key(&fixture, &id, &scope, b"refused", json!({"kind":"json","value":text("{}")})).await;
        assert_eq!(result["ok"], false);
        let exists: i64 = redis::cmd("EXISTS").arg("refused").query_async(&mut other).await.unwrap();
        assert_eq!(exists, 0);
        redis::cmd("FLUSHDB").exec_async(&mut other).await.unwrap();
    }
}

/// The JSON commands come from tests/c/json_stand_in.c, not from the real module.
#[tokio::test]
async fn json_documents_keep_their_text_type_and_expiry_on_a_stand_in() {
    let Some(address) = server("CACHEG_TEST_JSON") else { return };
    let fixture = Fixture::new();
    let id = fixture.create(draft("valkey", &address)).await;
    let connected = fixture.ok(CONNECT, id.clone()).await;
    assert_eq!(connected["json"], true);
    let mut other = redis_client(&address).await;
    let scope = json!({"kind":"redis","database":0});
    let source = r#"{ "id": 9007199254740993, "name": "Kapıda", "id": 1e400 }"#;
    let input = json!({"kind":"json","value":text(source),"ttl":"240000"});
    ok(create_key(&fixture, &id, &scope, b"doc", input.clone()).await);
    expect_error(&create_key(&fixture, &id, &scope, b"doc", input).await, "Conflict");
    expect_error(
        &create_key(&fixture, &id, &scope, b"broken", json!({"kind":"json","value":text("{")})).await,
        "Validation",
    );
    let at: i64 = redis::cmd("PEXPIRETIME").arg("doc").query_async(&mut other).await.unwrap();
    let (session, page) = read(&fixture, &id, &scope, b"doc").await;
    assert_eq!(page["metadata"]["kind"], "ReJSON-RL");
    assert_eq!(page["metadata"]["size"], source.len());
    assert_eq!(from_base64(&page["single"]["bytes"]), source.as_bytes());
    ok(write(&fixture, &session, json!({"kind":"json","action":"save","value":text("[1,2]")})).await);
    let kept: i64 = redis::cmd("PEXPIRETIME").arg("doc").query_async(&mut other).await.unwrap();
    assert!(kept.abs_diff(at) <= 5, "the document expiry moved from {at} to {kept}");
    let (session, page) = read(&fixture, &id, &scope, b"doc").await;
    assert_eq!(from_base64(&page["single"]["bytes"]), b"[1,2]");
    redis::cmd("JSON.SET").arg("doc").arg("$").arg("{}").exec_async(&mut other).await.unwrap();
    expect_error(
        &write(&fixture, &session, json!({"kind":"json","action":"save","value":text("null")})).await,
        "Conflict",
    );

    let large = format!("[\"{}\"]", "x".repeat(100_000));
    redis::cmd("JSON.SET").arg("large").arg("$").arg(&large).exec_async(&mut other).await.unwrap();
    let session = start(&fixture, &id, scope.clone(), b"large", false, None).await;
    let page = fixture.ok(NEXT, session).await;
    assert_eq!(page["single"]["truncated"], true);
    assert_eq!(page["writable"], false);
    assert_eq!(from_base64(&page["single"]["bytes"]).len(), 65_536);
    let huge = format!("[\"{}\"]", "x".repeat(3 * 1024 * 1024));
    redis::cmd("JSON.SET").arg("huge").arg("$").arg(&huge).exec_async(&mut other).await.unwrap();
    assert_eq!(read(&fixture, &id, &scope, b"huge").await.1["status"], "large");

    let mut names = json!({"scope":scope,"names":[STANDARD.encode("doc"), STANDARD.encode("large")]});
    names["id"] = id["id"].clone();
    let previews = fixture.ok("cacheg:keys:preview", names).await;
    assert_eq!(from_base64(&previews[0]["value"]["bytes"]), b"{}");
    assert_eq!(previews[1]["status"], "large");
    let (session, _) = read(&fixture, &id, &scope, b"doc").await;
    ok(write(&fixture, &session, json!({"kind":"json","action":"delete"})).await);
}
