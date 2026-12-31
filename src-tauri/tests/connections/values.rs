use std::collections::HashSet;

use base64::{Engine, engine::general_purpose::STANDARD};
use cacheg_lib::hazelcast;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::{keys::Measure, *};

const START: &str = "cacheg:keys:value-start";
const NEXT: &str = "cacheg:keys:value-next";
const STOP: &str = "cacheg:keys:value-stop";

async fn connect(fixture: &Fixture, mut fields: Value) -> Value {
    fields["readOnly"] = true.into();
    let id = fixture.create(fields).await;
    fixture.ok(CONNECT, id.clone()).await;
    id
}

pub(super) async fn start(
    fixture: &Fixture,
    id: &Value,
    scope: Value,
    key: &[u8],
    full: bool,
    expected: Option<&str>,
) -> Value {
    let mut input = request(json!({ "id": id["id"], "scope": scope, "name": STANDARD.encode(key), "full": full }));
    if let Some(kind) = expected {
        input["expectedType"] = kind.into();
    }
    fixture.ok(START, input.clone()).await;
    json!({ "id": id["id"], "requestId": input["requestId"] })
}

fn redis_scope(database: u32) -> Value {
    json!({ "kind": "redis", "database": database })
}

pub(super) fn from_base64(value: &Value) -> Vec<u8> {
    STANDARD.decode(value.as_str().unwrap()).unwrap()
}

pub(super) async fn redis_client(address: &str) -> redis::aio::MultiplexedConnection {
    redis::Client::open(format!("redis://{address}")).unwrap().get_multiplexed_async_connection().await.unwrap()
}

#[tokio::test]
async fn real_redis_and_valkey_value_types_permission_tls_and_connection_loss() {
    let fixture = Fixture::new();
    for (kind, prefix) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(prefix) else { continue };
        let mut client = redis_client(&address).await;
        redis::cmd("SELECT").arg(3).exec_async(&mut client).await.unwrap();
        let data = b"\x00\xff\r\nsecret-looking-fixture";
        let key = b"value:\x00\xff";
        redis::pipe()
            .cmd("SET")
            .arg(key.as_slice())
            .arg(data.as_slice())
            .arg("EX")
            .arg(120)
            .ignore()
            .cmd("HSET")
            .arg("value:hash")
            .arg(b"\xfffield".as_slice())
            .arg(data.as_slice())
            .ignore()
            .cmd("RPUSH")
            .arg("value:list")
            .arg(data.as_slice())
            .arg(vec![b'a'; 9 * 1024 * 1024])
            .arg("after large item")
            .ignore()
            .cmd("SADD")
            .arg("value:set")
            .arg(data.as_slice())
            .ignore()
            .cmd("ZADD")
            .arg("value:zset")
            .arg(2.5)
            .arg(data.as_slice())
            .ignore()
            .cmd("XADD")
            .arg("value:stream")
            .arg("1-0")
            .arg("field")
            .arg(data.as_slice())
            .arg("field")
            .arg("duplicate")
            .ignore()
            .exec_async(&mut client)
            .await
            .unwrap();
        let id = connect(&fixture, draft(kind, &address)).await;
        let (elapsed, results) = {
            let now = Instant::now();
            let mut results = Vec::new();
            for key in [key.as_slice(), b"value:hash", b"value:list", b"value:set", b"value:zset", b"value:stream"] {
                let session = start(&fixture, &id, redis_scope(3), key, false, None).await;
                results.push(fixture.ok(NEXT, session).await);
            }
            (now.elapsed(), results)
        };
        assert_eq!(
            results.iter().map(|page| page["metadata"]["kind"].as_str().unwrap()).collect::<Vec<_>>(),
            ["string", "hash", "list", "set", "zset", "stream"]
        );
        assert_eq!(results[0]["metadata"]["ttl"]["state"], "expiresAt");
        assert_eq!(from_base64(&results[0]["single"]["bytes"]), data);
        assert_eq!(from_base64(&results[1]["rows"][0][0]["value"]), b"\xfffield");
        assert_eq!(from_base64(&results[1]["rows"][0][1]["value"]), data);
        assert_eq!(results[2]["rows"][1][1]["kind"], "omitted");
        assert_eq!(from_base64(&results[2]["rows"][2][1]["value"]), b"after large item");
        assert_eq!(from_base64(&results[3]["rows"][0][0]["value"]), data);
        assert_eq!(from_base64(&results[4]["rows"][0][0]["value"]), data);
        assert_eq!(results[4]["rows"][0][1]["value"], "2.5");
        let fields = &results[5]["rows"][0][1]["value"];
        assert_eq!(from_base64(&fields[0][1]), data);
        assert_eq!(from_base64(&fields[1][0]), b"field");
        eprintln!("{kind} six value types including a 9 MiB omitted row: {elapsed:?}");

        let changed = start(&fixture, &id, redis_scope(3), b"value:hash", false, Some("string")).await;
        assert_eq!(fixture.ok(NEXT, changed).await["status"], "changed");
        redis::cmd("DEL").arg(key.as_slice()).exec_async(&mut client).await.unwrap();
        let gone = start(&fixture, &id, redis_scope(3), key, false, Some("string")).await;
        assert_eq!(fixture.ok(NEXT, gone).await["status"], "missing");

        redis::cmd("RPUSH").arg("value:lost").arg(vec!["a"; 200]).exec_async(&mut client).await.unwrap();
        let session = start(&fixture, &id, redis_scope(3), b"value:lost", false, None).await;
        let before = client_ids(&mut client).await;
        assert_eq!(fixture.ok(NEXT, session.clone()).await["hasMore"], true);
        let after = client_ids(&mut client).await;
        let socket = after.difference(&before).next().unwrap();
        redis::cmd("CLIENT").arg("KILL").arg("ID").arg(socket).exec_async(&mut client).await.unwrap();
        expect_error(&fixture.ipc.call(NEXT, session).await, "Disconnected");
        fixture.ok(DISCONNECT, id).await;

        let auth_address = env::var(format!("{prefix}_AUTH")).unwrap();
        let mut restricted = draft(kind, &auth_address);
        restricted["username"] = "value-reader".into();
        restricted["secret"] = secret(&env::var("CACHEG_TEST_ACL_PASSWORD").unwrap());
        let auth = connect(&fixture, restricted).await;
        let auth_password = env::var("CACHEG_TEST_PASSWORD").unwrap();
        let mut privileged = redis_client(&auth_address).await;
        redis::cmd("AUTH").arg(&auth_password).exec_async(&mut privileged).await.unwrap();
        redis::cmd("SET").arg("value:denied").arg(data.as_slice()).exec_async(&mut privileged).await.unwrap();
        let denied = start(&fixture, &auth, redis_scope(0), b"value:denied", false, None).await;
        let reply = fixture.ipc.call(NEXT, denied).await;
        expect_error(&reply, "PermissionDenied");
        assert!(!reply.to_string().contains("secret-looking-fixture"));
        fixture.ok(DISCONNECT, auth).await;

        let tls_address = env::var(format!("{prefix}_TLS")).unwrap();
        let mut secure = draft(kind, &tls_address);
        secure["tls"] = true.into();
        secure["caFile"] = env::var("CACHEG_TEST_CA").unwrap().into();
        let tls = connect(&fixture, secure).await;
        let secure_request = start(&fixture, &tls, redis_scope(0), b"value:missing", false, None).await;
        assert_eq!(fixture.ok(NEXT, secure_request).await["status"], "missing");
        fixture.ok(DISCONNECT, tls).await;
    }
    let audit = fixture.ok("cacheg:audit:list", json!({})).await;
    assert!(!audit.to_string().contains("secret-looking-fixture"));
    assert!(!fixture.events.lock().unwrap().iter().any(|event| event.to_string().contains("secret-looking-fixture")));
}

async fn client_ids(client: &mut redis::aio::MultiplexedConnection) -> HashSet<String> {
    let clients: String = redis::cmd("CLIENT").arg("LIST").query_async(client).await.unwrap();
    clients
        .lines()
        .filter_map(|line| line.split(' ').find_map(|part| part.strip_prefix("id=")).map(str::to_owned))
        .collect()
}

#[tokio::test]
async fn real_memcached_and_hazelcast_value_bytes_and_size_checks() {
    let fixture = Fixture::new();
    if let Some(address) = server("CACHEG_TEST_MEMCACHED") {
        let mut socket = TcpStream::connect(&address).await.unwrap();
        let data = b"\0\xff\r\nabc";
        let big = vec![b'm'; 100_000];
        let mut command = format!("set value-binary 305419896 180 {}\r\n", data.len()).into_bytes();
        command.extend(data);
        command.extend(format!("\r\nset value-large 0 0 {}\r\n", big.len()).as_bytes());
        command.extend(&big);
        command.extend(b"\r\n");
        socket.write_all(&command).await.unwrap();
        let mut reply = [0; 16];
        socket.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"STORED\r\nSTORED\r\n");
        let scope = json!({ "kind": "memcached" });
        let id = connect(&fixture, draft("memcached", &address)).await;
        let _memory = Measure::start("memcached", "binary and large value reads");
        let now = Instant::now();
        let first = start(&fixture, &id, scope.clone(), b"value-binary", false, None).await;
        let first = fixture.ok(NEXT, first).await;
        assert_eq!(first["single"]["flags"], "305419896");
        assert_eq!(first["metadata"]["ttl"]["state"], "expiresAt");
        assert_eq!(from_base64(&first["single"]["bytes"]), data);
        let large = start(&fixture, &id, scope.clone(), b"value-large", false, None).await;
        let large = fixture.ok(NEXT, large).await;
        assert_eq!(large["status"], "large");
        assert_eq!(large["metadata"]["size"], big.len());
        let full = start(&fixture, &id, scope, b"value-large", true, Some("item")).await;
        assert_eq!(from_base64(&fixture.ok(NEXT, full).await["single"]["bytes"]), big);
        eprintln!("Memcached binary, flags, size gate and deliberate read: {:?}", now.elapsed());
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    if let Some(address) = server("HAZELCAST_TEST_ADDRESS") {
        let id = connect(&fixture, draft("hazelcast", &address)).await;
        let fixture_map = env::var("HAZELCAST_FIXTURE_MAP").unwrap();
        let scope = json!({ "kind": "hazelcast", "map": fixture_map });
        let mut member = hazelcast::Client::connect(&address, "dev").await.unwrap();
        let _memory = Measure::start("hazelcast-single", "decoded and raw value reads");
        let now = Instant::now();
        for (name, decoded) in [
            ("string", Some("Java café 🦀")),
            ("integer", Some("-42")),
            ("long", Some("4294967301")),
            ("double", Some("-12.5")),
            ("boolean", Some("true")),
            ("json", Some("{\"java\":true}")),
            ("compact", None),
            ("portable", None),
            ("custom", None),
        ] {
            let key = hazelcast::Value::String(name.into()).encode().unwrap();
            let original = member.get(&fixture_map, &key).await.unwrap().unwrap();
            let session = start(&fixture, &id, scope.clone(), key.as_bytes(), false, None).await;
            let page = fixture.ok(NEXT, session).await;
            assert_eq!(from_base64(&page["single"]["bytes"]), original.as_bytes());
            assert_eq!(page["single"]["decoded"].as_str(), decoded);
            assert_eq!(page["single"]["rawOnly"], decoded.is_none());
            if decoded.is_none() {
                assert!(page["metadata"]["kind"].as_str().unwrap().contains(&original.type_id().to_string()));
            }
        }
        let numbers = format!("{fixture_map}-values");
        for (name, decoded) in [
            ("raw", None),
            ("byte", Some("-128")),
            ("short", Some("32767")),
            ("float", Some("1.25")),
            ("char", Some("é")),
            ("big-integer", Some("-900719925474099312345")),
            ("big-decimal", Some("12345678901234567890e-20")),
        ] {
            let key = hazelcast::Value::String(name.into()).encode().unwrap();
            let original = member.get(&numbers, &key).await.unwrap().unwrap();
            let scope = json!({ "kind": "hazelcast", "map": numbers });
            let session = start(&fixture, &id, scope, key.as_bytes(), false, None).await;
            let page = fixture.ok(NEXT, session).await;
            assert_eq!(from_base64(&page["single"]["bytes"]), original.as_bytes());
            assert_eq!(page["single"]["decoded"].as_str(), decoded);
            if decoded.is_none() {
                assert_eq!(page["single"]["typeId"], -12);
                assert!(original.as_bytes().ends_with(b"\x00\xff\r\n"));
            }
        }
        let map = format!("{fixture_map}-value-test");
        member.create_map(&map).await.unwrap();
        let scope = json!({ "kind": "hazelcast", "map": map });
        let key = hazelcast::Value::String("large".into()).encode().unwrap();
        let value = hazelcast::Value::String("h".repeat(96 * 1024));
        member.set(&map, &key, &value, Duration::from_secs(120)).await.unwrap();
        let preview = start(&fixture, &id, scope.clone(), key.as_bytes(), false, None).await;
        let preview = fixture.ok(NEXT, preview).await;
        assert_eq!(preview["status"], "large");
        assert_eq!(preview["metadata"]["ttl"]["state"], "expiresAt");
        assert_eq!(preview["metadata"]["size"], 96 * 1024 + 12);
        let full = start(&fixture, &id, scope, key.as_bytes(), true, Some("String")).await;
        assert_eq!(from_base64(&fixture.ok(NEXT, full).await["single"]["bytes"]), value.encode().unwrap().as_bytes());
        member.destroy_map(&map).await.unwrap();
        eprintln!("Hazelcast decoded and opaque values and framed size gate: {:?}", now.elapsed());
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

#[tokio::test]
async fn real_million_item_collections_and_100_mib_strings() {
    let fixture = Fixture::new();
    for (kind, prefix) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(prefix) else { continue };
        let mut client = redis_client(&address).await;
        let db = redis_scope(4);
        redis::cmd("SELECT").arg(4).exec_async(&mut client).await.unwrap();
        let id = connect(&fixture, draft(kind, &address)).await;
        let seed = Instant::now();
        for first in (0..1_000_000).step_by(2_000) {
            let members: Vec<_> = (first..first + 2_000).map(|index| format!("value-{index}")).collect();
            redis::cmd("SADD").arg("value:million").arg(members).exec_async(&mut client).await.unwrap();
        }
        let seeded = seed.elapsed();
        {
            let _memory = Measure::start(kind, "million-item value");
            let now = Instant::now();
            let session = start(&fixture, &id, db.clone(), b"value:million", false, None).await;
            let first = fixture.ok(NEXT, session.clone()).await;
            let first_elapsed = now.elapsed();
            assert_eq!(first["total"], 1_000_000);
            let mut rows = HashSet::new();
            for index in 0..12 {
                let page = if index == 0 { first.clone() } else { fixture.ok(NEXT, session.clone()).await };
                assert_eq!(page["hasMore"], true);
                for row in page["rows"].as_array().unwrap() {
                    assert!(rows.insert(row[0]["value"].as_str().unwrap().to_owned()));
                }
            }
            assert!(!rows.is_empty() && rows.len() < 2_000);
            let read = now.elapsed();
            let stop = Instant::now();
            fixture.ok(STOP, session.clone()).await;
            expect_error(&fixture.ipc.call(NEXT, session).await, "Cancelled");
            eprintln!(
                "{kind} million-item set: seeded {seeded:?}, first page {first_elapsed:?}, {} rows in {read:?}, Stop {:?}",
                rows.len(),
                stop.elapsed()
            );
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        redis::cmd("DEL").arg("value:million").exec_async(&mut client).await.unwrap();
        let seed = Instant::now();
        redis::cmd("SETRANGE")
            .arg("value:100m")
            .arg(100 * 1024 * 1024 - 1)
            .arg("Z")
            .exec_async(&mut client)
            .await
            .unwrap();
        let seeded = seed.elapsed();
        {
            let _memory = Measure::start(kind, "100 MiB string preview");
            let now = Instant::now();
            let session = start(&fixture, &id, db.clone(), b"value:100m", false, None).await;
            let preview = fixture.ok(NEXT, session).await;
            assert_eq!(preview["metadata"]["size"], 100 * 1024 * 1024);
            assert_eq!(preview["single"]["truncated"], true);
            assert_eq!(from_base64(&preview["single"]["bytes"]), vec![0; 64 * 1024]);
            eprintln!("{kind} 100 MiB string: seeded {seeded:?}, 64 KiB preview {:?}", now.elapsed());
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        redis::cmd("DEL").arg("value:100m").exec_async(&mut client).await.unwrap();
        fixture.ok(DISCONNECT, id).await;
    }
}
