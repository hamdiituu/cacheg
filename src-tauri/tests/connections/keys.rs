use std::collections::HashSet;

use base64::{Engine, engine::general_purpose::STANDARD};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;

use super::*;

const START: &str = "cacheg:keys:start";
const NEXT: &str = "cacheg:keys:next";
const STOP: &str = "cacheg:keys:stop";
const INSPECT: &str = "cacheg:keys:inspect";

async fn connected(fixture: &Fixture, kind: &str, address: &str) -> Value {
    let mut fields = draft(kind, address);
    fields["readOnly"] = true.into();
    let id = fixture.create(fields).await;
    fixture.ok(CONNECT, id.clone()).await;
    id["id"].clone()
}

async fn start(fixture: &Fixture, id: &Value, scope: Value, pattern: &str, kind: Option<&str>) -> Value {
    let input = request(json!({ "id": id, "scope": scope, "pattern": pattern, "keyType": kind }));
    fixture.ok(START, input.clone()).await;
    json!({ "id": id, "requestId": input["requestId"] })
}

fn redis_db(database: i32) -> Value {
    json!({ "kind": "redis", "database": database })
}

fn memcached() -> Value {
    json!({ "kind": "memcached" })
}

fn names(page: &Value) -> impl Iterator<Item = Vec<u8>> {
    page["keys"].as_array().unwrap().iter().map(|key| STANDARD.decode(key["bytes"].as_str().unwrap()).unwrap())
}

async fn inspect(fixture: &Fixture, id: &Value, scope: Value, key: &[u8]) -> Value {
    fixture.ok(INSPECT, json!({ "id": id, "scope": scope, "names": [STANDARD.encode(key)], "includeSize": true })).await
        [0]
    .clone()
}

async fn all(fixture: &Fixture, session: &Value) -> (usize, bool, usize) {
    let mut count = 0;
    for number in 1..5000 {
        let page = fixture.ok(NEXT, session.clone()).await;
        count += page["keys"].as_array().unwrap().len();
        if page["hasMore"] == false {
            return (count, page["capped"].as_bool().unwrap(), number);
        }
    }
    panic!("listing did not terminate");
}

async fn redis_client(address: &str) -> redis::aio::MultiplexedConnection {
    redis::Client::open(format!("redis://{address}")).unwrap().get_multiplexed_async_connection().await.unwrap()
}

#[tokio::test]
async fn redis_and_valkey_filters_database_metadata_and_permission() {
    let fixture = Fixture::new();
    for (kind, prefix) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(prefix) else { continue };
        let mut data = redis_client(&address).await;
        redis::cmd("SELECT").arg(1).exec_async(&mut data).await.unwrap();
        let name = b"fixture:\0\xff\n:binary";
        let other = b"fixture:\0\xfe\n:binary";
        redis::pipe()
            .cmd("SET")
            .arg(name.as_slice())
            .arg("payload")
            .arg("EX")
            .arg(180)
            .ignore()
            .cmd("SET")
            .arg(other.as_slice())
            .arg("payload")
            .ignore()
            .cmd("HSET")
            .arg("fixture:hash")
            .arg("field")
            .arg("value")
            .ignore()
            .exec_async(&mut data)
            .await
            .unwrap();
        let id = connected(&fixture, kind, &address).await;
        let default = start(&fixture, &id, redis_db(0), "fixture:*", None).await;
        assert_eq!(all(&fixture, &default).await.0, 0);
        let filtered = start(&fixture, &id, redis_db(1), "fixture:*", Some("string")).await;
        let page = fixture.ok(NEXT, filtered).await;
        assert_eq!(names(&page).collect::<HashSet<_>>(), HashSet::from([name.to_vec(), other.to_vec()]));
        let detail = inspect(&fixture, &id, redis_db(1), name).await;
        assert_eq!(detail["kind"], "string");
        assert_eq!(detail["ttl"]["state"], "expiresAt");
        assert!(detail["size"].as_u64().unwrap() > 0);
        let batch = fixture
            .ok(
                INSPECT,
                json!({
                    "id": id, "scope": redis_db(1), "names": [
                        STANDARD.encode(name), STANDARD.encode(other), STANDARD.encode(b"fixture:missing"),
                    ], "includeSize": true,
                }),
            )
            .await;
        assert!(batch[0]["size"].as_u64().unwrap() > 0);
        assert!(batch[1]["size"].as_u64().unwrap() > 0);
        assert_eq!(batch[2]["exists"], false);
        assert!(batch[2]["size"].is_null());
        assert_eq!(inspect(&fixture, &id, redis_db(1), other).await["ttl"]["state"], "persistent");
        assert_eq!(inspect(&fixture, &id, redis_db(0), name).await["exists"], false);
        let hash = start(&fixture, &id, redis_db(1), "fixture:*", Some("hash")).await;
        assert_eq!(all(&fixture, &hash).await.0, 1);
        let empty_pattern = start(&fixture, &id, redis_db(1), "no-match:*", None).await;
        assert_eq!(all(&fixture, &empty_pattern).await.0, 0);
        fixture.ok(DISCONNECT, json!({ "id": id })).await;

        let address = env::var(format!("{prefix}_AUTH")).unwrap();
        let mut restricted = draft(kind, &address);
        restricted["readOnly"] = true.into();
        restricted["username"] = "operator".into();
        restricted["secret"] = secret(&env::var("CACHEG_TEST_ACL_PASSWORD").unwrap());
        let id = fixture.create(restricted).await;
        fixture.ok(CONNECT, id.clone()).await;
        let denied = start(&fixture, &id["id"], redis_db(0), "", None).await;
        let error = fixture.ipc.call(NEXT, denied).await;
        expect_error(&error, "PermissionDenied");
        assert!(error["error"]["message"].as_str().unwrap().contains("NOPERM"));
        let metadata = fixture
            .ipc
            .call(
                INSPECT,
                json!({
                    "id": id["id"], "scope": redis_db(0), "names": [STANDARD.encode(name)], "includeSize": true,
                }),
            )
            .await;
        expect_error(&metadata, "PermissionDenied");
    }
}

struct Scan {
    args: Vec<Vec<u8>>,
    response: oneshot::Sender<Option<Vec<u8>>>,
    closed: oneshot::Receiver<()>,
}

async fn command(socket: &mut BufReader<TcpStream>) -> std::io::Result<Option<Vec<Vec<u8>>>> {
    let mut header = String::new();
    if socket.read_line(&mut header).await? == 0 {
        return Ok(None);
    }
    let len: usize = header.trim_end().strip_prefix('*').unwrap().parse().unwrap();
    let mut args = Vec::new();
    for _ in 0..len {
        header.clear();
        socket.read_line(&mut header).await?;
        let len: usize = header.trim_end().strip_prefix('$').unwrap().parse().unwrap();
        let mut arg = vec![0; len + 2];
        socket.read_exact(&mut arg).await?;
        assert_eq!(&arg[len..], b"\r\n");
        arg.truncate(len);
        args.push(arg);
    }
    Ok(Some(args))
}

async fn mock_redis(listener: TcpListener, scans: mpsc::UnboundedSender<Scan>) {
    let mut sockets = JoinSet::new();
    loop {
        let (socket, _) = listener.accept().await.unwrap();
        let scans = scans.clone();
        sockets.spawn(async move {
            let mut socket = BufReader::new(socket);
            while let Ok(Some(args)) = command(&mut socket).await {
                let response = match args[0].as_slice() {
                    b"PING" => b"+PONG\r\n".to_vec(),
                    b"HELLO" | b"INFO" | b"COMMAND" => b"-NOPERM fixture\r\n".to_vec(),
                    b"SCAN" => {
                        let (response, on_response) = oneshot::channel();
                        let (closed, on_close) = oneshot::channel();
                        scans.send(Scan { args, response, closed: on_close }).unwrap();
                        tokio::select! {
                            reply = on_response => match reply {
                                Ok(Some(bytes)) => bytes,
                                _ => break,
                            },
                            input = socket.fill_buf() => {
                                assert!(input.is_ok_and(|data| data.is_empty()));
                                closed.send(()).unwrap();
                                break;
                            }
                        }
                    }
                    _ => panic!("Unexpected key listing command"),
                };
                if socket.get_mut().write_all(&response).await.is_err() {
                    break;
                }
            }
        });
    }
}

fn scan_response(cursor: u64, names: &[&[u8]]) -> Vec<u8> {
    let cursor = cursor.to_string();
    let mut response = format!("*2\r\n${}\r\n{cursor}\r\n*{}\r\n", cursor.len(), names.len()).into_bytes();
    for name in names {
        response.extend(format!("${}\r\n", name.len()).as_bytes());
        response.extend(*name);
        response.extend(b"\r\n");
    }
    response
}

fn pending(fixture: &Fixture, session: &Value) -> tokio::task::JoinHandle<Value> {
    let (ipc, session) = (fixture.ipc.clone(), session.clone());
    tokio::spawn(async move { ipc.call(NEXT, session).await })
}

async fn scan_request(rx: &mut mpsc::UnboundedReceiver<Scan>) -> Scan {
    tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap().unwrap()
}

#[tokio::test]
async fn scan_dedupe_independent_stop_disconnect_and_dropped_transport() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let (scans, mut received) = mpsc::unbounded_channel();
    let server = tokio::spawn(mock_redis(listener, scans));
    let fixture = Fixture::new();
    let id = connected(&fixture, "redis", &address).await;
    let session = start(&fixture, &id, redis_db(0), "a*", Some("string")).await;
    let first = pending(&fixture, &session);
    let scan = scan_request(&mut received).await;
    assert_eq!(scan.args, [b"SCAN".as_slice(), b"0", b"COUNT", b"256", b"MATCH", b"a*", b"TYPE", b"string"]);
    scan.response.send(Some(scan_response(17, &[b"a:\x00\xff", b"a:\x00\xff", b"a:\x00\xfe"]))).unwrap();
    let first = ok(first.await.unwrap());
    assert_eq!(names(&first).collect::<Vec<_>>(), [b"a:\x00\xff".to_vec(), b"a:\x00\xfe".to_vec()]);
    let second = pending(&fixture, &session);
    let scan = scan_request(&mut received).await;
    assert_eq!(scan.args[1], b"17");
    scan.response.send(Some(scan_response(21, &[b"a:\x00\xff", b"a:new"]))).unwrap();
    assert_eq!(names(&ok(second.await.unwrap())).collect::<Vec<_>>(), [b"a:new".to_vec()]);

    let third = pending(&fixture, &session);
    let scan = scan_request(&mut received).await;
    fixture.ok(STOP, session.clone()).await;
    tokio::time::timeout(Duration::from_secs(2), scan.closed).await.unwrap().unwrap();
    expect_error(&third.await.unwrap(), "Cancelled");

    let previous = start(&fixture, &id, redis_db(0), "", None).await;
    let old_reply = pending(&fixture, &previous);
    let scan = scan_request(&mut received).await;
    let next = start(&fixture, &id, redis_db(0), "new*", None).await;
    let reply = pending(&fixture, &next);
    let other_scan = scan_request(&mut received).await;
    assert_eq!(other_scan.args.last().unwrap(), b"new*");
    fixture.ok(STOP, previous).await;
    tokio::time::timeout(Duration::from_secs(5), scan.closed).await.unwrap().unwrap();
    expect_error(&old_reply.await.unwrap(), "Cancelled");
    other_scan.response.send(None).unwrap();
    let dropped = reply.await.unwrap();
    expect_error(&dropped, "Disconnected");
    assert!(dropped["error"]["message"].as_str().unwrap().contains("connection was lost"));

    let next = start(&fixture, &id, redis_db(0), "", None).await;
    let reply = pending(&fixture, &next);
    let scan = scan_request(&mut received).await;
    fixture.ok(DISCONNECT, json!({ "id": id })).await;
    tokio::time::timeout(Duration::from_secs(2), scan.closed).await.unwrap().unwrap();
    expect_error(&reply.await.unwrap(), "Disconnected");
    server.abort();
}

#[tokio::test]
async fn hazelcast_lists_large_maps_across_one_and_two_members() {
    use cacheg_lib::hazelcast::{Client, Data, Value as DataValue};

    for (endpoint, map_var, members) in [
        ("HAZELCAST_TEST_ADDRESS", "HAZELCAST_SINGLE_LARGE_MAP", 1),
        ("HAZELCAST_TEST_CLUSTER_ADDRESS", "HAZELCAST_CLUSTER_LARGE_MAP", 2),
    ] {
        let Some(address) = server(endpoint) else { continue };
        let map = env::var(map_var).unwrap();
        let fixture = Fixture::new();
        let id = connected(&fixture, "hazelcast", &address).await;
        let shown = fixture.ok("cacheg:keys:maps", json!({ "id": id })).await;
        assert!(shown.as_array().unwrap().contains(&json!(map)));
        let scope = json!({ "kind": "hazelcast", "map": map });
        let session = start(&fixture, &id, scope.clone(), "", None).await;
        let mut transport = Client::connect(&address, "dev").await.unwrap();
        transport.ping().await.unwrap();
        let owned = transport.partition_owners().iter().flatten().collect::<HashSet<_>>();
        assert_eq!(owned.len(), members);

        let mut owners = HashSet::new();
        let mut seen = HashSet::new();
        let mut known = false;
        let mut opaque = false;
        let mut string_keys = 0;
        let mut pages = 0;
        let started = Instant::now();
        loop {
            let page = fixture.ok(NEXT, session.clone()).await;
            pages += 1;
            assert!(pages < 5000 && page["capped"] == false);
            let keys = page["keys"].as_array().unwrap();
            assert!(keys.len() <= 256);
            for (key, data) in keys.iter().zip(names(&page)) {
                string_keys += usize::from(key["keyType"] == "String");
                let data = Data::from_bytes(data).unwrap();
                owners.insert(transport.partition_owners()[transport.partition_for(&data) as usize].unwrap());
                if key["label"] == "large:\0:\n:café" {
                    known = true;
                    let metadata = inspect(&fixture, &id, scope.clone(), data.as_bytes()).await;
                    assert_eq!(metadata["kind"], "String");
                    assert_eq!(metadata["ttl"]["state"], "persistent");
                    assert!(metadata["size"].as_u64().unwrap() > 0);
                }
                if key["label"].is_null() {
                    opaque = true;
                    assert!(key["keyType"].as_str().unwrap().starts_with("Raw bytes"));
                    let metadata = inspect(&fixture, &id, scope.clone(), data.as_bytes()).await;
                    assert!(metadata["exists"].as_bool().unwrap());
                    assert_eq!(metadata["kind"], "Raw bytes (type 91)");
                }
                assert!(seen.insert(data));
            }
            if page["hasMore"] == false {
                break;
            }
        }
        assert!(known && opaque && pages > 1);
        assert_eq!(seen.len(), 12_002);
        assert_eq!(string_keys, 12_001);
        assert_eq!(owners.len(), members);
        for n in 0..12_000 {
            assert!(seen.contains(&DataValue::String(format!("large:{n}")).encode().unwrap()));
        }
        eprintln!(
            "Hazelcast {members} member(s): {} keys in {pages} pages, {string_keys} matching String, {:?} elapsed",
            seen.len(),
            started.elapsed()
        );
    }
}

async fn mem_send(address: &str, command: &[u8]) -> BufReader<TcpStream> {
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream.write_all(command).await.unwrap();
    BufReader::new(stream)
}

async fn mem_line(reader: &mut BufReader<TcpStream>) -> String {
    let mut line = String::new();
    assert!(reader.read_line(&mut line).await.unwrap() > 0);
    line
}

async fn mem_stat(address: &str, name: &str) -> u64 {
    let mut stream = mem_send(address, b"stats\r\n").await;
    let prefix = format!("STAT {name} ");
    loop {
        let line = mem_line(&mut stream).await;
        assert_ne!(line, "END\r\n", "missing {name} stat");
        if let Some(value) = line.strip_prefix(&prefix) {
            return value.trim().parse().unwrap();
        }
    }
}

async fn wait_crawler(address: &str, running: u64) {
    let deadline = Instant::now() + Duration::from_secs(8);
    while mem_stat(address, "lru_crawler_running").await != running {
        assert!(Instant::now() < deadline, "crawler did not reach state {running}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn memcached_refuses_dump_and_still_opens_an_exact_name() {
    let Some(address) = server("CACHEG_TEST_MEMCACHED_REFUSED") else { return };
    let mut socket = mem_send(&address, b"set typed 0 120 3\r\nyes\r\n").await;
    assert_eq!(mem_line(&mut socket).await, "STORED\r\n");

    let fixture = Fixture::new();
    let id = connected(&fixture, "memcached", &address).await;
    let listing = start(&fixture, &id, memcached(), "", None).await;
    let refused = fixture.ipc.call(NEXT, listing).await;
    expect_error(&refused, "ListingRefused");
    let opened = inspect(&fixture, &id, memcached(), b"typed").await;
    assert_eq!(opened["kind"], "item");
    assert_eq!(opened["size"], 3);
    assert_eq!(opened["ttl"]["state"], "estimatedAt");
    assert_eq!(inspect(&fixture, &id, memcached(), b"absent").await["exists"], false);
}

const MILLION: usize = 1_000_000;
const BATCH: usize = 4000;

#[tokio::test]
async fn million_redis_keys_full_cursor_and_cap() {
    let Some(address) = server("CACHEG_TEST_REDIS") else { return };
    let Some(measure) = Measure::start("redis", "million-key") else { return };
    let mut client = redis_client(&address).await;
    redis::cmd("SELECT").arg(2).exec_async(&mut client).await.unwrap();
    let seed = Instant::now();
    for start in (0..MILLION).step_by(BATCH) {
        let mut pipeline = redis::pipe();
        for i in start..start + BATCH {
            let key = large_key(i);
            if i % 5 == 1 {
                pipeline.cmd("HSET").arg(&key).arg("field").arg("x").ignore();
            } else {
                pipeline.cmd("SET").arg(&key).arg("x".repeat(if i % 3 == 0 { 256 } else { 1 })).ignore();
            }
            if i.is_multiple_of(2) {
                pipeline.cmd("EXPIRE").arg(&key).arg(3600).ignore();
            }
        }
        pipeline.exec_async(&mut client).await.unwrap();
    }
    assert_eq!(redis::cmd("DBSIZE").query_async::<usize>(&mut client).await.unwrap(), MILLION);
    let seeded = seed.elapsed();
    let fixture = Fixture::new();
    let id = connected(&fixture, "redis", &address).await;
    let started = Instant::now();
    let filtered = start(&fixture, &id, redis_db(2), "million:sample:*", Some("string")).await;
    let (count, capped, pages) = all(&fixture, &filtered).await;
    let scanned = started.elapsed();
    assert_eq!((count, capped), (MILLION / 100, false));
    let mut demos = redis::pipe();
    for n in 0..9 {
        demos.cmd("SET").arg(format!("demo:{n}")).arg("x").ignore();
    }
    demos.exec_async(&mut client).await.unwrap();
    let demo = start(&fixture, &id, redis_db(2), "demo:*", None).await;
    assert_eq!(all(&fixture, &demo).await.0, 9);
    let started = Instant::now();
    let capped_list = start(&fixture, &id, redis_db(2), "", None).await;
    let mut candidates = Vec::new();
    loop {
        let page = fixture.ok(NEXT, capped_list.clone()).await;
        candidates.extend(page["keys"].as_array().unwrap().iter().map(|key| key["bytes"].clone()));
        if page["hasMore"] == false {
            assert_eq!(page["capped"], true);
            break;
        }
    }
    let cap_time = started.elapsed();
    assert_eq!(candidates.len(), 100_000);
    let filter_started = Instant::now();
    let (mut matches, mut longest, mut ping_max) = (0, Duration::ZERO, Duration::ZERO);
    for (index, batch) in candidates.chunks(16).enumerate() {
        let request = json!({ "id": id, "scope": redis_db(2), "names": batch, "includeSize": true });
        let read = async {
            let began = Instant::now();
            let result = fixture.ok(INSPECT, request).await;
            (result, began.elapsed())
        };
        let ping = async {
            if !index.is_multiple_of(64) {
                return Duration::ZERO;
            }
            let began = Instant::now();
            assert_eq!(redis::cmd("PING").query_async::<String>(&mut client).await.unwrap(), "PONG");
            began.elapsed()
        };
        let ((result, elapsed), ping_time) = tokio::join!(read, ping);
        longest = longest.max(elapsed);
        ping_max = ping_max.max(ping_time);
        matches += result
            .as_array()
            .unwrap()
            .iter()
            .filter(|info| {
                info["kind"] == "string"
                    && info["ttl"]["state"] == "expiresAt"
                    && info["size"].as_u64().is_some_and(|size| size > 200)
            })
            .count();
    }
    assert!((1..candidates.len()).contains(&matches));
    eprintln!(
        "Redis loaded-key type/time/size: {matches}/100000 matched in {:?}, longest 16-key IPC/server batch {longest:?}, max concurrent PING {ping_max:?}",
        filter_started.elapsed()
    );
    measure.report("Redis", seeded, scanned, pages, cap_time);
    redis::cmd("FLUSHDB").exec_async(&mut client).await.unwrap();
}

#[tokio::test]
async fn million_memcached_keys_stream_stop_busy_exact_names_and_cap() {
    use std::io::Write as _;

    let Some(address) = server("CACHEG_TEST_MEMCACHED") else { return };
    let Some(measure) = Measure::start("memcached", "million-key") else { return };
    let mut socket = mem_send(&address, b"version\r\n").await;
    assert!(mem_line(&mut socket).await.starts_with("VERSION "));
    let seed = Instant::now();
    for start in (0..MILLION).step_by(BATCH) {
        let mut batch = Vec::new();
        for i in start..start + BATCH {
            let value = "x".repeat(if i % 3 == 0 { 48 } else { 1 });
            let ttl = if i.is_multiple_of(2) { 3600 } else { 0 };
            write!(batch, "set {} 0 {ttl} {} noreply\r\n{value}\r\n", large_key(i), value.len()).unwrap();
        }
        batch.extend(b"version\r\n");
        socket.get_mut().write_all(&batch).await.unwrap();
        assert!(mem_line(&mut socket).await.starts_with("VERSION "));
    }
    assert_eq!(mem_stat(&address, "curr_items").await, MILLION as u64);
    assert_eq!(mem_stat(&address, "evictions").await, 0);
    let seeded = seed.elapsed();

    let binary = b"binary:\0\xff\n+%";
    let command = format!("ms {} 3 b\r\nyes\r\n", STANDARD.encode(binary));
    socket.get_mut().write_all(command.as_bytes()).await.unwrap();
    assert_eq!(mem_line(&mut socket).await, "HD\r\n");
    let fixture = Fixture::new();
    let id = connected(&fixture, "memcached", &address).await;
    let other = connected(&fixture, "memcached", &address).await;
    let listing = start(&fixture, &id, memcached(), "", None).await;
    let first = fixture.ok(NEXT, listing.clone()).await;
    assert_eq!(first["keys"].as_array().unwrap().len(), 256);
    assert_eq!(first["hasMore"], true);
    wait_crawler(&address, 1).await;

    let competing = start(&fixture, &other, memcached(), "", None).await;
    let error = fixture.ipc.call(NEXT, competing).await;
    assert_eq!(error["error"]["category"], "ListingBusy", "a second dump did not report busy");

    let began = Instant::now();
    let info = inspect(&fixture, &id, memcached(), binary).await;
    let latency = began.elapsed();
    assert_eq!(info["size"], 3);
    assert_eq!(info["ttl"]["state"], "persistent");
    assert_eq!(mem_stat(&address, "lru_crawler_running").await, 1);
    fixture.ok(STOP, listing.clone()).await;
    expect_error(&fixture.ipc.call(NEXT, listing).await, "Cancelled");
    wait_crawler(&address, 0).await;
    eprintln!("Memcached metaget during active million-item dump: {latency:?}");

    let started = Instant::now();
    let sampled = start(&fixture, &id, memcached(), "million:sample:", None).await;
    let (count, capped, pages) = all(&fixture, &sampled).await;
    let scanned = started.elapsed();
    assert_eq!((count, capped), (MILLION / 100, false));
    let exact = start(&fixture, &id, memcached(), "binary:", None).await;
    let mut found = None;
    loop {
        let page = fixture.ok(NEXT, exact.clone()).await;
        if let Some(key) = names(&page).next() {
            assert!(found.replace(key).is_none());
        }
        if page["hasMore"] == false {
            break;
        }
    }
    assert_eq!(found.as_deref(), Some(binary.as_slice()));
    let started = Instant::now();
    let capped_list = start(&fixture, &id, memcached(), "", None).await;
    let (mut count, mut matches, mut longest) = (0, 0, Duration::ZERO);
    loop {
        let began = Instant::now();
        let page = fixture.ok(NEXT, capped_list.clone()).await;
        longest = longest.max(began.elapsed());
        let keys = page["keys"].as_array().unwrap();
        count += keys.len();
        matches += keys
            .iter()
            .filter(|item| {
                let info = &item["snapshot"];
                info["kind"] == "item"
                    && info["ttl"]["state"] == "expiresAt"
                    && info["size"].as_u64().is_some_and(|size| size > 110)
            })
            .count();
        if page["hasMore"] == false {
            assert_eq!(page["capped"], true);
            break;
        }
    }
    assert_eq!(count, 100_000);
    assert!((1..count).contains(&matches));
    let cap_time = started.elapsed();
    eprintln!(
        "Memcached snapshot type/time/size: {matches}/{count} matched in {cap_time:?}, longest snapshot page {longest:?}, no extra metadata calls"
    );
    wait_crawler(&address, 0).await;
    assert_eq!(mem_stat(&address, "evictions").await, 0);
    measure.report("Memcached", seeded, scanned, pages, cap_time);
}

fn large_key(index: usize) -> String {
    if index.is_multiple_of(100) { format!("million:sample:{index:07}") } else { format!("million:key:{index:07}") }
}

/// Mark the interval in which the runner samples the test process and server.
pub(super) struct Measure(std::path::PathBuf);

impl Measure {
    pub(super) fn start(server_kind: &str, workload: &str) -> Option<Self> {
        let path = std::path::PathBuf::from(server("CACHEG_TEST_BENCHMARK")?);
        fs::write(path.with_extension("pending"), format!("{server_kind} {} {workload}", std::process::id())).unwrap();
        fs::rename(path.with_extension("pending"), &path).unwrap();
        Some(Self(path))
    }

    fn report(self, server: &str, seeded: Duration, full: Duration, pages: usize, cap: Duration) {
        eprintln!(
            "{server} million-key run: seeded in {seeded:?}, full filtered listing in {full:?} ({pages} pages), capped listing in {cap:?}"
        );
    }
}

impl Drop for Measure {
    fn drop(&mut self) {
        fs::remove_file(&self.0).ok();
    }
}

/// Relay real protocol traffic and allow the test to close only the metadata socket.
async fn relay(address: &str) -> (String, mpsc::UnboundedReceiver<oneshot::Sender<()>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let local = listener.local_addr().unwrap().to_string();
    let target = address.parse::<std::net::SocketAddr>().unwrap();
    assert!(target.ip().is_loopback());
    let (opened, accepted) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let mut sockets = JoinSet::new();
        loop {
            let (mut app, _) = listener.accept().await.unwrap();
            let mut server = TcpStream::connect(target).await.unwrap();
            let (close, dropped) = oneshot::channel();
            opened.send(close).unwrap();
            sockets.spawn(async move {
                tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut app, &mut server) => {},
                    _ = async { if dropped.await.is_err() { std::future::pending::<()>().await; } } => {},
                }
            });
        }
    });
    (local, accepted, task)
}

async fn metadata_socket(sockets: &mut mpsc::UnboundedReceiver<oneshot::Sender<()>>) -> oneshot::Sender<()> {
    tokio::time::timeout(Duration::from_secs(3), sockets.recv()).await.unwrap().unwrap()
}

#[tokio::test]
async fn metadata_reuses_one_socket_switches_database_and_recovers_on_the_next_read() {
    for (kind, variable) in
        [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY"), ("hazelcast", "HAZELCAST_TEST_ADDRESS")]
    {
        let Some(target) = server(variable) else { continue };
        let (local, mut sockets, task) = relay(&target).await;
        let fixture = Fixture::new();
        let id = connected(&fixture, kind, &local).await;
        let primary = metadata_socket(&mut sockets).await;
        let (scope, key) = if kind == "hazelcast" {
            let map = env::var("HAZELCAST_FIXTURE_MAP").unwrap();
            let maps = fixture.ok("cacheg:keys:maps", json!({ "id": id })).await;
            assert!(maps.as_array().unwrap().contains(&json!(map)));
            let key = cacheg_lib::hazelcast::Value::String("string".into()).encode().unwrap();
            (json!({ "kind": "hazelcast", "map": map }), key.as_bytes().to_vec())
        } else {
            let mut client = redis_client(&target).await;
            redis::pipe()
                .cmd("SELECT")
                .arg(3)
                .ignore()
                .cmd("SET")
                .arg("reuse-test")
                .arg("db-three")
                .ignore()
                .exec_async(&mut client)
                .await
                .unwrap();
            (redis_db(3), b"reuse-test".to_vec())
        };
        assert_eq!(inspect(&fixture, &id, scope.clone(), &key).await["exists"], true);
        let metadata = metadata_socket(&mut sockets).await;
        if kind != "hazelcast" {
            let visible = fixture
                .ok(
                    INSPECT,
                    json!({
                        "id": id, "scope": redis_db(3), "names": [STANDARD.encode(&key)], "includeSize": false,
                    }),
                )
                .await;
            assert_eq!(visible[0]["kind"], "string");
            assert_eq!(inspect(&fixture, &id, redis_db(0), &key).await["exists"], false);
        }
        assert_eq!(inspect(&fixture, &id, scope.clone(), &key).await["exists"], true);
        assert!(sockets.try_recv().is_err(), "{kind} opened another metadata connection");
        metadata.send(()).unwrap();
        let input = json!({ "id": id, "scope": scope, "names": [STANDARD.encode(&key)], "includeSize": true });
        expect_error(&fixture.ipc.call(INSPECT, input.clone()).await, "Disconnected");
        assert!(sockets.try_recv().is_err());
        assert_eq!(fixture.ok(INSPECT, input.clone()).await[0]["exists"], true);
        let recovered = metadata_socket(&mut sockets).await;
        fixture.ok(DISCONNECT, json!({ "id": id })).await;
        expect_error(&fixture.ipc.call(INSPECT, input).await, "Disconnected");
        // Relay tasks drop their receivers on EOF from both client transports.
        for mut socket in [primary, recovered] {
            tokio::time::timeout(Duration::from_secs(3), socket.closed()).await.unwrap();
        }
        task.abort();
    }
}

#[tokio::test]
async fn stop_closes_an_in_flight_value_transport() {
    let fixture = Fixture::new();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let (opened, mut requests) = mpsc::unbounded_channel();
    let server = tokio::spawn(async move {
        let mut sockets = JoinSet::new();
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let opened = opened.clone();
            sockets.spawn(async move {
                let mut socket = BufReader::new(socket);
                while let Ok(Some(args)) = command(&mut socket).await {
                    let response: &[u8] = match args[0].as_slice() {
                        b"PING" => b"+PONG\r\n",
                        b"HELLO" | b"INFO" | b"COMMAND" => b"-NOPERM fixture\r\n",
                        b"CLIENT" => b"+OK\r\n",
                        b"TYPE" => b"+string\r\n",
                        b"PTTL" => b":-1\r\n",
                        b"STRLEN" => b":20\r\n",
                        b"GETRANGE" => {
                            let (closed, receiver) = oneshot::channel();
                            opened.send(receiver).unwrap();
                            assert!(socket.fill_buf().await.is_ok_and(|bytes| bytes.is_empty()));
                            let _ = closed.send(());
                            break;
                        }
                        _ => panic!("Unexpected fixture command"),
                    };
                    if socket.get_mut().write_all(response).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    let id = connected(&fixture, "redis", &address).await;
    let input = request(json!({ "id": id, "scope": redis_db(0), "name": STANDARD.encode(b"value"), "full": false }));
    let session = json!({ "id": id, "requestId": input["requestId"] });
    fixture.ok("cacheg:keys:value-start", input).await;
    let reading = tokio::spawn({
        let ipc = fixture.ipc.clone();
        let session = session.clone();
        async move { ipc.call("cacheg:keys:value-next", session).await }
    });
    let closed = tokio::time::timeout(Duration::from_secs(5), requests.recv()).await.unwrap().unwrap();
    fixture.ok("cacheg:keys:value-stop", session).await;
    tokio::time::timeout(Duration::from_secs(5), closed).await.unwrap().unwrap();
    expect_error(&reading.await.unwrap(), "Cancelled");
    server.abort();
    let _ = server.await;
}

const PREVIEW: &str = "cacheg:keys:preview";

async fn previews(fixture: &Fixture, id: &Value, scope: Value, names: &[&[u8]]) -> Value {
    let names = names.iter().map(|name| STANDARD.encode(name)).collect::<Vec<_>>();
    fixture.ok(PREVIEW, json!({ "id": id, "scope": scope, "names": names })).await
}

#[tokio::test]
async fn real_server_table_previews_bound_values_on_read_only_profiles() {
    use cacheg_lib::hazelcast;
    let fixture = Fixture::new();
    let json = br#"{"n":9007199254740993}"#;
    let large = "x".repeat(48 * 1024);
    for (kind, prefix) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(prefix) else { continue };
        let mut client = redis_client(&address).await;
        redis::pipe()
            .cmd("SET")
            .arg("preview:json")
            .arg(json.as_slice())
            .ignore()
            .cmd("SET")
            .arg("preview:long")
            .arg(&large)
            .ignore()
            .cmd("HSET")
            .arg("preview:hash")
            .arg("name")
            .arg("value")
            .ignore()
            .cmd("RPUSH")
            .arg("preview:list")
            .arg(&["a", "b", "c", "d", "e"][..])
            .ignore()
            .cmd("SADD")
            .arg("preview:set")
            .arg("member")
            .ignore()
            .cmd("ZADD")
            .arg("preview:zset")
            .arg(9)
            .arg("member")
            .ignore()
            .cmd("XADD")
            .arg("preview:stream")
            .arg("1-0")
            .arg("field")
            .arg("value")
            .ignore()
            .cmd("RPUSH")
            .arg("preview:oversized")
            .arg(&large)
            .ignore()
            .exec_async(&mut client)
            .await
            .unwrap();
        let id = connected(&fixture, kind, &address).await;
        let values = previews(
            &fixture,
            &id,
            redis_db(0),
            &[
                b"preview:json",
                b"preview:long",
                b"preview:oversized",
                b"preview:hash",
                b"preview:list",
                b"preview:set",
                b"preview:zset",
                b"preview:stream",
                b"preview:empty",
            ],
        )
        .await;
        assert_eq!(super::values::from_base64(&values[0]["value"]["bytes"]), json);
        assert_eq!(super::values::from_base64(&values[1]["value"]["bytes"]), &large.as_bytes()[..1024]);
        assert_eq!(values[1]["value"]["truncated"], true);
        assert_eq!(values[2]["status"], "large");
        for (index, kind) in ["hash", "list", "set", "zset", "stream"].into_iter().enumerate() {
            assert_eq!(values[index + 3]["status"], "collection");
            assert_eq!(values[index + 3]["kind"], kind);
            assert_eq!(values[index + 3]["rows"].as_array().unwrap().len(), if kind == "list" { 4 } else { 1 });
        }
        assert_eq!(values[8]["status"], "gone");
        fixture.ok(DISCONNECT, json!({ "id": id })).await;
    }
    for setting in ["CACHEG_TEST_MEMCACHED", "CACHEG_TEST_MEMCACHED_ASCII"] {
        let Some(address) = server(setting) else { continue };
        let mut data = format!("set preview:json 0 0 {}\r\n", json.len()).into_bytes();
        data.extend(json);
        data.extend(format!("\r\nset preview:large 0 0 {}\r\n{large}\r\n", large.len()).as_bytes());
        let mut setup = mem_send(&address, &data).await;
        assert_eq!(mem_line(&mut setup).await, "STORED\r\n");
        assert_eq!(mem_line(&mut setup).await, "STORED\r\n");
        let id = connected(&fixture, "memcached", &address).await;
        let values = previews(&fixture, &id, memcached(), &[b"preview:large", b"preview:json", b"preview:empty"]).await;
        assert_eq!(values[0]["status"], "large");
        assert_eq!(super::values::from_base64(&values[1]["value"]["bytes"]), json);
        assert_eq!(values[2]["status"], "gone");
        fixture.ok(DISCONNECT, json!({ "id": id })).await;
    }
    if let Some(address) = server("HAZELCAST_TEST_ADDRESS") {
        let map = format!("preview-{}", uuid::Uuid::new_v4());
        let mut member = hazelcast::Client::connect(&address, "dev").await.unwrap();
        member.create_map(&map).await.unwrap();
        let big = hazelcast::Value::String("large".into()).encode().unwrap();
        let small = hazelcast::Value::String("small".into()).encode().unwrap();
        let gone = hazelcast::Value::String("gone".into()).encode().unwrap();
        member.set(&map, &big, &hazelcast::Value::String(large), Duration::from_secs(60)).await.unwrap();
        let text = String::from_utf8(json.to_vec()).unwrap();
        member.set(&map, &small, &hazelcast::Value::Json(text.clone()), Duration::from_secs(60)).await.unwrap();
        let id = connected(&fixture, "hazelcast", &address).await;
        let values = previews(
            &fixture,
            &id,
            json!({ "kind": "hazelcast", "map": map }),
            &[big.as_bytes(), small.as_bytes(), gone.as_bytes()],
        )
        .await;
        assert_eq!(values[0]["status"], "large");
        assert_eq!(values[1]["value"]["decoded"], text);
        assert_eq!(values[2]["status"], "gone");
    }
}

#[tokio::test]
async fn json_preview_filter_checks_100000_loaded_redis_keys() {
    let Some(address) = server("CACHEG_TEST_REDIS") else { return };
    let mut data = redis_client(&address).await;
    let mut other = redis_client(&address).await;
    let scope = redis_db(4);
    redis::cmd("SELECT").arg(4).exec_async(&mut data).await.unwrap();
    const COUNT: usize = 100_000;
    const BOUND: i128 = 9_007_199_254_740_992;
    let seeded = Instant::now();
    for start in (0..COUNT).step_by(2000) {
        let mut pipeline = redis::pipe();
        for index in start..start + 2000 {
            pipeline
                .cmd("SET")
                .arg(format!("json-preview:{index:05}"))
                .arg(format!(r#"{{"bucket":{},"ok":true}}"#, BOUND + (index % 5) as i128))
                .ignore();
        }
        pipeline.exec_async(&mut data).await.unwrap();
    }
    let seeded = seeded.elapsed();
    let _measure = Measure::start("redis", "100,000-key JSON preview filter");
    let fixture = Fixture::new();
    let id = connected(&fixture, "redis", &address).await;
    let started = Instant::now();
    let listing = start(&fixture, &id, scope.clone(), "json-preview:*", None).await;
    let mut loaded = Vec::with_capacity(COUNT);
    loop {
        let page = fixture.ok(NEXT, listing.clone()).await;
        loaded.extend(page["keys"].as_array().unwrap().iter().map(|key| key["bytes"].as_str().unwrap().to_string()));
        if page["hasMore"] == false {
            break;
        }
    }
    assert_eq!(loaded.len(), COUNT);
    let listed = started.elapsed();

    #[derive(serde::Deserialize)]
    struct Row<'a> {
        #[serde(borrow)]
        bucket: &'a serde_json::value::RawValue,
    }

    let (stop, mut stopped) = oneshot::channel();
    let pings = tokio::spawn(async move {
        let mut times = Vec::new();
        loop {
            let started = Instant::now();
            assert_eq!(redis::cmd("PING").query_async::<String>(&mut other).await.unwrap(), "PONG");
            times.push(started.elapsed());
            tokio::select! {
                _ = &mut stopped => return times,
                _ = tokio::time::sleep(Duration::from_millis(2)) => {},
            }
        }
    });
    let started = Instant::now();
    let mut matches = 0;
    let mut longest = Duration::ZERO;
    for names in loaded.chunks(32) {
        let began = Instant::now();
        let reply = fixture.ok(PREVIEW, json!({ "id": id, "scope": scope, "names": names })).await;
        assert_eq!(reply.as_array().unwrap().len(), names.len());
        longest = longest.max(began.elapsed());
        for value in reply.as_array().unwrap() {
            assert_eq!(value["value"]["truncated"], false);
            let bytes = super::values::from_base64(&value["value"]["bytes"]);
            let row: Row = serde_json::from_slice(&bytes).unwrap();
            if row.bucket.get().parse::<i128>().unwrap() > BOUND {
                matches += 1;
            }
        }
        tokio::task::yield_now().await;
    }
    let checked = started.elapsed();
    let _ = stop.send(());
    let mut pings = pings.await.unwrap();
    pings.sort_unstable();
    assert_eq!(matches, 80_000);
    eprintln!(
        "Redis JSON previews: seeded {seeded:?}, loaded {COUNT} in {listed:?}, checked {COUNT} in {checked:?}, {matches} matches, longest batch {longest:?}, concurrent PING p95 {:?}, max {:?} ({} samples)",
        pings[pings.len() * 95 / 100],
        pings.last().unwrap(),
        pings.len()
    );
}

#[tokio::test]
async fn database_counts_and_search_syntax_work_on_redis_and_valkey() {
    const DATABASES: &str = "cacheg:keys:databases";
    for (kind, setting) in [("redis", "CACHEG_TEST_REDIS"), ("valkey", "CACHEG_TEST_VALKEY")] {
        let Some(address) = server(setting) else { continue };
        let fixture = Fixture::new();
        let id = connected(&fixture, kind, &address).await;
        let request = json!({ "id": id });
        assert_eq!(fixture.ok(DATABASES, request.clone()).await, json!([]));

        let mut client = redis_client(&address).await;
        redis::cmd("SELECT").arg(3).exec_async(&mut client).await.unwrap();
        let data = [r"prefix-needle-tail", r"prefix-star*-tail", r"prefix-path\one-tail", r"prefix-box[?]-tail"];
        for key in data {
            redis::cmd("SET").arg(key).arg("fixture").exec_async(&mut client).await.unwrap();
        }
        assert_eq!(fixture.ok(DATABASES, request.clone()).await, json!([{ "database": 3, "keys": data.len() }]));
        let empty = start(&fixture, &id, redis_db(0), "", None).await;
        assert_eq!(all(&fixture, &empty).await.0, 0);
        for (pattern, key) in [
            ("needle", data[0]),
            (r"*\**", data[1]),
            (r"path\one", data[2]),
            (r"prefix-path\\*-tail", data[2]),
            (r"*box\[\?\]*", data[3]),
            ("prefix-need?e-*", data[0]),
        ] {
            let listing = start(&fixture, &id, redis_db(3), pattern, None).await;
            assert_eq!(names(&fixture.ok(NEXT, listing).await).collect::<Vec<_>>(), [key.as_bytes().to_vec()]);
        }
        // Distinct consumers on one profile must not replace each other's server cursor.
        let sidebar = start(&fixture, &id, redis_db(3), "", None).await;
        let tab = start(&fixture, &id, redis_db(3), "needle", None).await;
        let (sidebar_names, tab_names) = tokio::join!(all(&fixture, &sidebar), all(&fixture, &tab));
        assert_eq!(sidebar_names.0, data.len());
        assert_eq!(tab_names.0, 1);
        let no_type_match = start(&fixture, &id, redis_db(3), "needle", Some("hash")).await;
        assert_eq!(all(&fixture, &no_type_match).await.0, 0);
        assert_eq!(fixture.ok(DATABASES, request.clone()).await, json!([{ "database": 3, "keys": data.len() }]));
        redis::cmd("DEL").arg(&data[..]).exec_async(&mut client).await.unwrap();

        let Some(auth) = server(&format!("{setting}_AUTH")) else { continue };
        let mut seeded =
            redis::Client::open(format!("redis://:{}@{auth}/3", env::var("CACHEG_TEST_PASSWORD").unwrap()))
                .unwrap()
                .get_multiplexed_async_connection()
                .await
                .unwrap();
        redis::cmd("SET").arg("info-denied:fixture").arg("value").exec_async(&mut seeded).await.unwrap();
        let mut fields = draft(kind, &auth);
        fields["database"] = 3.into();
        fields["username"] = "browse-reader".into();
        fields["secret"] = secret(&env::var("CACHEG_TEST_ACL_PASSWORD").unwrap());
        fields["readOnly"] = true.into();
        let restricted = fixture.create(fields).await;
        fixture.ok(CONNECT, restricted.clone()).await;
        assert_eq!(fixture.ok(DATABASES, restricted.clone()).await, Value::Null);
        let browse = start(&fixture, &restricted["id"], redis_db(3), "", None).await;
        assert_eq!(names(&fixture.ok(NEXT, browse).await).collect::<Vec<_>>(), [b"info-denied:fixture".to_vec()]);
        redis::cmd("DEL").arg("info-denied:fixture").exec_async(&mut seeded).await.unwrap();
    }
}
