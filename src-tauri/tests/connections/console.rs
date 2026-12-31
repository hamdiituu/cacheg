use std::sync::atomic::Ordering;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;

use super::writes::WriteRelay;
use super::*;

/// A console session that numbers its own commands, as the tab does.
struct Console<'a> {
    fixture: &'a Fixture,
    id: Value,
    session: String,
    sequence: std::cell::Cell<u32>,
}

impl<'a> Console<'a> {
    async fn open(fixture: &'a Fixture, id: &Value, database: i32) -> Self {
        let session = uuid::Uuid::new_v4().to_string();
        fixture.ok("cacheg:console:open", json!({"id":id["id"],"sessionId":session,"database":database})).await;
        Self { fixture, id: id["id"].clone(), session, sequence: 0.into() }
    }

    async fn send(&self, line: &str, confirmation: Option<&str>) -> Value {
        self.sequence.set(self.sequence.get() + 1);
        let mut input = json!({"id":self.id,"sessionId":self.session,"sequence":self.sequence.get(),"line":line});
        if let Some(token) = confirmation {
            input["confirmation"] = token.into();
        }
        self.fixture.ok("cacheg:console:run", input).await
    }

    async fn run(&self, line: &str) -> Value {
        self.send(line, None).await
    }

    #[track_caller]
    fn reply(output: Value) -> Value {
        assert_eq!(output["status"], "reply", "{output}");
        assert_eq!(output["failed"], false, "{output}");
        output["reply"].clone()
    }

    async fn failure(&self, line: &str, text: &str) {
        let output = self.run(line).await;
        assert_eq!(output["status"], "failure", "{line}: {output}");
        assert!(output["message"].as_str().unwrap().contains(text), "{line}: {output}");
    }

    async fn stop(&self) {
        let input = json!({"id":self.id,"sessionId":self.session,"sequence":self.sequence.get()});
        self.fixture.ok("cacheg:console:stop", input).await;
    }
}

async fn confirmations(fixture: &Fixture, redis: Value, memcached: Value) {
    let mut settings = fixture.ok("cacheg:settings:load", json!({})).await;
    settings["confirmations"] = json!({ "redis": redis, "memcached": memcached });
    fixture.ok("cacheg:settings:save", json!({ "settings": settings })).await;
}

async fn client(address: &str) -> redis::aio::MultiplexedConnection {
    redis::Client::open(format!("redis://{address}")).unwrap().get_multiplexed_async_connection().await.unwrap()
}

#[tokio::test]
async fn real_redis_and_valkey_console_keeps_bytes_confirms_and_stops() {
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let id = fixture.create(draft(kind, &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let mut other = client(&address).await;
        redis::cmd("SELECT").arg(6).exec_async(&mut other).await.unwrap();
        redis::cmd("FLUSHDB").exec_async(&mut other).await.unwrap();
        let console = Console::open(&fixture, &id, 6).await;

        assert_eq!(Console::reply(console.run(r#"SET "k\x00\xff" "v\x0d\x0a\xfe""#).await)["value"], "OK");
        let stored: Vec<u8> = redis::cmd("GET").arg(b"k\0\xff").query_async(&mut other).await.unwrap();
        assert_eq!(stored, b"v\r\n\xfe");
        let reply = Console::reply(console.run(r#"GET "k\x00\xff""#).await);
        assert_eq!(reply, json!({"kind":"binary","value":STANDARD.encode(b"v\r\n\xfe")}));
        Console::reply(console.run("HSET h a 1 b 2").await);
        assert_eq!(Console::reply(console.run("HGETALL h").await)["kind"], "map");
        assert_eq!(Console::reply(console.run("GET absent").await)["kind"], "nil");
        let output = console.run("HGET k").await;
        assert_eq!(output["failed"], true);
        assert!(output["reply"]["value"].as_str().unwrap().contains("wrong number of arguments"), "{output}");
        assert_eq!(console.run("GET h").await["reply"]["kind"], "error");

        // A reply over the limit is cut and the next command gets a fresh socket.
        redis::cmd("SETRANGE").arg("huge").arg(3 * 1024 * 1024).arg("x").exec_async(&mut other).await.unwrap();
        console.failure("GET huge", "Reply cut").await;
        redis::cmd("DEL").arg("huge").exec_async(&mut other).await.unwrap();
        let output = console.run("PING").await;
        assert_eq!(output["database"], 6);
        assert_eq!(Console::reply(output)["value"], "PONG");

        assert_eq!(console.run("SELECT 7").await["database"], 7);
        Console::reply(console.run("SET seven 1").await);
        assert_eq!(console.run("SELECT 6").await["database"], 6);
        assert_eq!(Console::reply(console.run("EXISTS seven").await)["value"], "0");
        redis::cmd("SELECT").arg(7).exec_async(&mut other).await.unwrap();
        redis::cmd("DEL").arg("seven").exec_async(&mut other).await.unwrap();
        redis::cmd("SELECT").arg(6).exec_async(&mut other).await.unwrap();

        for refused in
            ["MONITOR", "MULTI", "EVAL 'return 1' 0", "AUTH secret", "HELLO 3", "SUBSCRIBE c", "CLIENT REPLY OFF"]
        {
            assert_eq!(console.run(refused).await["status"], "failure", "{refused}");
        }
        let size = async |other: &mut redis::aio::MultiplexedConnection| -> i64 {
            redis::cmd("DBSIZE").query_async(other).await.unwrap()
        };
        assert_eq!(size(&mut other).await, 2);
        let question = console.run("FLUSHDB").await;
        assert_eq!(question["status"], "confirmation");
        assert_eq!(size(&mut other).await, 2);
        let token = question["token"].as_str().unwrap();
        assert_eq!(console.send("FLUSHDB ASYNC", Some(token)).await["status"], "failure");
        assert_eq!(console.send("FLUSHDB", Some(token)).await["status"], "failure");
        assert_eq!(size(&mut other).await, 2);
        let question = console.run("FLUSHDB").await;
        Console::reply(console.send("FLUSHDB", question["token"].as_str()).await);
        assert_eq!(size(&mut other).await, 0);

        // A blocked command holds up neither other reads nor another console.
        let second = Console::open(&fixture, &id, 6).await;
        let started = Instant::now();
        let (blocked, ()) = tokio::join!(console.run("BLPOP queue 0"), async {
            loop {
                let list: String = redis::cmd("CLIENT").arg("LIST").query_async(&mut other).await.unwrap();
                if list.contains("cmd=blpop") {
                    break;
                }
                assert!(started.elapsed() < Duration::from_secs(8));
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(Console::reply(second.run("PING").await)["value"], "PONG");
            fixture.ok("cacheg:keys:databases", id.clone()).await;
            console.stop().await;
        });
        assert_eq!(blocked["status"], "failure");
        assert!(blocked["message"].as_str().unwrap().contains("result is unknown"), "{blocked}");
        assert!(started.elapsed() < Duration::from_secs(20));
        let output = console.run("DBSIZE").await;
        assert_eq!(output["database"], 6);
        Console::reply(output);

        let summary = fixture.ok("cacheg:conn:summary", id.clone()).await;
        assert!(summary["version"].is_string() && summary["memoryBytes"].as_u64().unwrap() > 0, "{summary}");
        assert!(summary["clients"].as_u64().unwrap() > 0 && summary["databases"].is_array());
        assert_eq!(summary["mode"], "standalone");
        let catalog = fixture.ok("cacheg:console:catalog", id.clone()).await;
        assert!(catalog.as_array().unwrap().iter().any(|item| item["name"] == "GET"));
        let audit = fixture.ok("cacheg:audit:list", json!({})).await.to_string();
        assert!(!audit.contains("queue") && !audit.contains("seven"));
    }
}

#[tokio::test]
async fn read_only_console_sends_no_write_and_a_lost_write_is_unknown() {
    for (kind, setting, signature, write, read, others) in [
        (
            "redis",
            "CACHEG_TEST_REDIS",
            b"*3\r\n$3\r\nSET\r\n".as_slice(),
            "SET lost value",
            "GET lost",
            ["DEL lost", "GETDEL lost", "FLUSHDB"],
        ),
        (
            "valkey",
            "CACHEG_TEST_VALKEY",
            b"*3\r\n$3\r\nSET\r\n",
            "SET lost value",
            "GET lost",
            ["DEL lost", "GETDEL lost", "FLUSHDB"],
        ),
        (
            "memcached",
            "CACHEG_TEST_MEMCACHED",
            b"set lost ",
            "set lost 0 0 value",
            "get lost",
            ["delete lost", "mg lost v T9", "flush_all"],
        ),
    ] {
        let Some(address) = server(setting) else { continue };
        let relay = WriteRelay::new(
            address.clone(),
            signature,
            &[
                b"*2\r\n$3\r\nDEL\r\n",
                b"*2\r\n$6\r\nGETDEL\r\n",
                b"*1\r\n$7\r\nFLUSHDB\r\n",
                b"delete ",
                b"mg lost v T",
                b"flush_all",
            ],
        )
        .await;
        let fixture = Fixture::new();
        let mut profile = draft(kind, &relay.address);
        profile["readOnly"] = true.into();
        let id = fixture.create(profile).await;
        fixture.ok(CONNECT, id.clone()).await;
        let console = Console::open(&fixture, &id, 0).await;
        Console::reply(console.run(read).await);
        for refused in others.into_iter().chain([write]) {
            assert_eq!(console.run(refused).await["status"], "failure", "{refused}");
        }
        assert!(!relay.any_write.load(Ordering::Relaxed), "{kind}");

        let id = fixture.create(draft(kind, &relay.address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let console = Console::open(&fixture, &id, 0).await;
        relay.cut.store(true, Ordering::Relaxed);
        console.failure(write, "result is unknown").await;
        assert_eq!(relay.count.load(Ordering::Relaxed), 1);
        assert_ne!(Console::reply(console.run(read).await)["kind"], "error");
        let cleanup = if kind == "memcached" { "delete lost" } else { "DEL lost" };
        let question = console.run(cleanup).await;
        assert_eq!(question["status"], "confirmation", "{question}");
        assert_eq!(console.send(cleanup, question["token"].as_str()).await["status"], "reply");
    }
}

#[tokio::test]
async fn real_memcached_and_hazelcast_console_rules_and_summaries() {
    if let Some(address) = server("CACHEG_TEST_MEMCACHED") {
        let fixture = Fixture::new();
        let id = fixture.create(draft("memcached", &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let console = Console::open(&fixture, &id, 0).await;
        Console::reply(console.run(r#"set con 5 0 "a\x00\x0d\x0aflush_all""#).await);
        let reply = Console::reply(console.run("get con").await).to_string();
        assert!(reply.contains(&STANDARD.encode(b"a\0\r\nflush_all")), "{reply}");
        console.failure(r#"get "con\x0d\x0aflush_all""#, "Invalid Memcached").await;
        assert_eq!(console.run("flush_all").await["status"], "confirmation");
        assert_eq!(console.run("add con 0 0 again").await["failed"], true);
        assert_eq!(console.run("delete con").await["status"], "confirmation");
        confirmations(&fixture, json!(null), json!(["add"])).await;
        assert_eq!(console.run("add con 0 0 again").await["status"], "confirmation");
        Console::reply(console.run("delete con").await);
        let summary = fixture.ok("cacheg:conn:summary", id.clone()).await;
        assert!(summary["version"].is_string() && summary["memoryLimitBytes"].as_u64().unwrap() > 0, "{summary}");
        assert!(summary["items"].is_u64() && summary["evictions"].is_u64() && summary["databases"].is_null());
    }
    if let Some(address) = server("HAZELCAST_TEST_ADDRESS") {
        let fixture = Fixture::new();
        let id = fixture.create(draft("hazelcast", &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let open = json!({"id":id["id"],"sessionId":"one","database":0});
        expect_error(&fixture.ipc.call("cacheg:console:open", open).await, "Validation");
        let summary = fixture.ok("cacheg:conn:summary", id).await;
        assert!(summary["members"].as_u64().unwrap() >= 1 && summary["version"].is_string(), "{summary}");
        assert!(summary["maps"].as_array().unwrap().iter().all(|map| map["size"].is_u64()), "{summary}");
        assert!(summary["memoryBytes"].is_null());
    }
}

#[tokio::test]
async fn console_shows_denied_commands_and_summary_values() {
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS_AUTH"), ("valkey", "CACHEG_TEST_VALKEY_AUTH")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let mut profile = draft(kind, &address);
        profile["username"] = "operator".into();
        profile["secret"] = secret(&env::var("CACHEG_TEST_ACL_PASSWORD").unwrap());
        let id = fixture.create(profile).await;
        fixture.ok(CONNECT, id.clone()).await;
        let console = Console::open(&fixture, &id, 0).await;
        let output = console.run("GET any").await;
        assert!(output["reply"]["value"].as_str().unwrap().contains("NOPERM"), "{output}");
        let summary = fixture.ok("cacheg:conn:summary", id).await;
        for name in ["memoryBytes", "clients", "databases", "uptimeSeconds", "hitRate"] {
            assert!(summary[name].is_null(), "{name}: {summary}");
        }
    }
}

#[tokio::test]
async fn the_saved_list_decides_what_asks_on_real_servers() {
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let id = fixture.create(draft(kind, &address)).await;
        fixture.ok(CONNECT, id.clone()).await;
        let console = Console::open(&fixture, &id, 5).await;
        let exists = async || Console::reply(console.run("EXISTS asked").await)["value"] == "1";
        Console::reply(console.run("SET asked 1").await);
        for line in ["del asked", "UNLINK asked"] {
            assert_eq!(console.run(line).await["status"], "confirmation");
            assert!(exists().await);
        }
        // The change applies to a console that is already open.
        confirmations(&fixture, json!(["set", "config set"]), json!(null)).await;
        assert_eq!(console.run("SET asked 2").await["status"], "confirmation");
        assert_eq!(console.run("CONFIG SET timeout 0").await["status"], "confirmation");
        Console::reply(console.run("DEL asked").await);
        assert!(!exists().await);
        assert_eq!(console.run("MONITOR").await["status"], "failure");

        let mut settings = fixture.ok("cacheg:settings:load", json!({})).await;
        assert_eq!(settings["confirmations"]["redis"], json!(["CONFIG SET", "SET"]));
        settings["confirmations"]["redis"] = json!(["MONITOR"]);
        expect_error(&fixture.ipc.call("cacheg:settings:save", json!({ "settings": settings })).await, "Validation");
        for stored in ["not json", r#"{"theme":"light"}"#, r#"{"confirmations":{"redis":["NOPE"]}}"#] {
            fixture.db.set_setting("app", stored).unwrap();
            assert_eq!(console.run("DEL asked").await["status"], "confirmation", "{stored}");
        }

        // With an empty list nothing asks, and a read-only connection still sends no write.
        confirmations(&fixture, json!([]), json!([])).await;
        let mut profile = draft(kind, &address);
        profile["readOnly"] = true.into();
        let id = fixture.create(profile).await;
        fixture.ok(CONNECT, id.clone()).await;
        let read_only = Console::open(&fixture, &id, 5).await;
        Console::reply(console.run("SET asked 3").await);
        for line in ["DEL asked", "FLUSHDB"] {
            read_only.failure(line, "read-only connection").await;
        }
        for line in ["GET asked", "TOUCH asked", "PFCOUNT none", "BITFIELD_RO asked GET u4 0"] {
            Console::reply(read_only.run(line).await);
        }
        assert!(exists().await);
        Console::reply(console.run("DEL asked").await);
    }
}
