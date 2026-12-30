use std::{
    collections::{HashMap, HashSet},
    env, fs,
    future::Future,
    io::Write,
    time::Duration,
};

use cacheg_lib::hazelcast::{Client, Data, Decoded, Error, MAX_PAGE_SIZE, Result, Value};
use tokio::time::{Instant, sleep};

const TTL: Duration = Duration::from_secs(45);
const UPDATE_TTL: Duration = Duration::from_secs(120);

fn configured(var: &str) -> Option<String> {
    let value = env::var(var).ok().filter(|s| !s.is_empty());
    if value.is_none() {
        eprintln!("Skipping real Hazelcast test: {var} is unset");
    }
    value
}

fn unique() -> String {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    format!("cacheg-trial-{:032x}", u128::from_be_bytes(bytes))
}

fn string(value: &str) -> Data {
    Value::String(value.into()).encode().unwrap()
}

// A test assertion can unwind. Join the test task, then destroy its maps even on failure.
async fn with_cleanup(
    address: &str,
    maps: &[&str],
    test: impl Future<Output = Result<()>> + Send + 'static,
) -> Result<()> {
    let outcome = tokio::spawn(test).await;
    let mut client = Client::connect(address, "dev").await?;
    let mut cleanup = Ok(());
    for name in maps {
        if let Err(error) = client.destroy_map(name).await {
            eprintln!("Could not destroy {name}: {error}");
            cleanup = Err(error);
        }
    }
    outcome.expect("server assertion task")?;
    cleanup
}

fn values() -> [Value; 6] {
    [
        Value::String("Rust café 🦀".into()),
        Value::I32(-124),
        Value::I64(4_294_967_309),
        Value::Double(-12.5),
        Value::Boolean(false),
        Value::Json("{\"rust\":[1,true]}".into()),
    ]
}

async fn collect_keys(client: &mut Client, map: &str, limit: usize) -> Result<HashSet<Data>> {
    let mut cursor = client.key_cursor(map);
    assert!(matches!(client.keys_page(&mut cursor, 0).await, Err(Error::InvalidInput(_))));
    assert!(matches!(client.keys_page(&mut cursor, MAX_PAGE_SIZE + 1).await, Err(Error::InvalidInput(_))));
    let mut keys = HashSet::new();
    for _ in 0..2_000 {
        let page = client.keys_page(&mut cursor, limit).await?;
        assert!(page.keys.len() <= limit);
        for key in page.keys {
            assert!(keys.insert(key), "duplicate key in a stable map");
        }
        if !page.has_more {
            let exhausted = client.keys_page(&mut cursor, limit).await?;
            assert!(!exhausted.has_more && exhausted.keys.is_empty());
            return Ok(keys);
        }
    }
    panic!("iteration did not terminate");
}

#[tokio::test]
async fn single_member_authentication_maps_types_and_expiry() -> Result<()> {
    let Some(address) = configured("HAZELCAST_TEST_ADDRESS") else {
        return Ok(());
    };
    let wrong = Client::connect(address.as_str(), &unique()).await;
    assert!(matches!(wrong, Err(Error::WrongClusterName)), "{:?}", wrong.err());
    let map = unique();
    let internal = format!("__{map}");
    with_cleanup(&address, &[&map, &internal], {
        let (address, map, internal) = (address.clone(), map.clone(), internal.clone());
        async move {
            let mut client = Client::connect(address.as_str(), "dev").await?;
            client.ping().await?;
            client.create_map(&map).await?;
            client.create_map(&internal).await?;
            let names = client.list_maps().await?;
            assert!(names.contains(&map));
            assert!(!names.iter().any(|name| name.starts_with("__")));
            let keys = [
                string("s"),
                Value::I32(3).encode()?,
                Value::I64(3).encode()?,
                Value::Double(3.25).encode()?,
                string("bool"),
                string("json"),
            ];
            for (key, value) in keys.iter().zip(values()) {
                assert!(client.get(&map, key).await?.is_none());
                assert!(client.entry_view(&map, key).await?.is_none());
                assert!(!client.set_ttl(&map, key, TTL).await?);
                client.set(&map, key, &value, TTL).await?;
                let initial = client.entry_view(&map, key).await?.unwrap();
                assert_eq!(initial.value.decode()?, Decoded::Known(value.clone()));
                let initial = initial.remaining_ttl.unwrap();
                assert!(initial > Duration::from_secs(25) && initial <= TTL + Duration::from_secs(1));
                assert!(client.set_ttl(&map, key, UPDATE_TTL).await?);
                let updated = client.entry_view(&map, key).await?.unwrap().remaining_ttl.unwrap();
                assert!(updated > initial && updated <= UPDATE_TTL + Duration::from_secs(1));
                assert_eq!(client.get(&map, key).await?.unwrap().decode()?, Decoded::Known(value));
            }
            assert_eq!(collect_keys(&mut client, &map, 1).await?, keys.clone().into_iter().collect());
            for key in keys {
                client.delete(&map, &key).await?;
                assert!(client.get(&map, &key).await?.is_none());
            }

            let key = string("expires");
            client.set(&map, &key, &Value::Boolean(true), Duration::ZERO).await?;
            assert_eq!(client.entry_view(&map, &key).await?.unwrap().remaining_ttl, None);
            assert!(client.set_ttl(&map, &key, Duration::from_secs(1)).await?);
            let deadline = Instant::now() + Duration::from_secs(8);
            while client.get(&map, &key).await?.is_some() {
                assert!(Instant::now() < deadline, "entry did not expire");
                sleep(Duration::from_millis(100)).await;
            }
            Ok(())
        }
    })
    .await
}

#[tokio::test]
async fn one_address_routes_to_both_cluster_members() -> Result<()> {
    let Some(address) = configured("HAZELCAST_TEST_CLUSTER_ADDRESS") else {
        return Ok(());
    };
    let map = unique();
    with_cleanup(&address, &[&map], {
        let (address, map) = (address.clone(), map.clone());
        async move {
            let mut client = Client::connect(address.as_str(), "dev").await?;
            client.create_map(&map).await?;
            client.set(&map, &string("initialize"), &Value::Boolean(true), Duration::ZERO).await?;
            client.delete(&map, &string("initialize")).await?;
            let deadline = Instant::now() + Duration::from_secs(20);
            let owners = loop {
                client.ping().await?;
                let owners = client.partition_owners();
                let distinct: HashSet<_> = owners.iter().flatten().collect();
                if distinct.len() == 2 && owners.iter().all(Option::is_some) {
                    assert!(distinct.contains(&client.connected_member()));
                    break owners.to_vec();
                }
                assert!(Instant::now() < deadline, "expected all partitions owned across exactly two members");
                sleep(Duration::from_millis(100)).await;
            };
            assert!(client.list_maps().await?.contains(&map));

            let mut keys = HashMap::new();
            let mut reached = HashMap::new();
            for n in 0..480 {
                let key = if n % 2 == 0 { string(&format!("route-{n}")) } else { Value::I64(n).encode()? };
                let owner = owners[client.partition_for(&key) as usize].unwrap();
                let hits = reached.entry(owner).or_insert(0);
                if *hits < 96 {
                    *hits += 1;
                    let value = values()[n as usize % 6].clone();
                    client.set(&map, &key, &value, Duration::ZERO).await?;
                    keys.insert(key, value);
                }
            }
            assert_eq!(reached.len(), 2);
            assert!(reached.values().all(|count| *count >= 32));
            assert_eq!(collect_keys(&mut client, &map, 3).await?, keys.keys().cloned().collect());
            for (key, value) in keys {
                assert_eq!(client.get(&map, &key).await?.unwrap().decode()?, Decoded::Known(value));
                assert!(client.set_ttl(&map, &key, UPDATE_TTL).await?);
                let view = client.entry_view(&map, &key).await?.unwrap();
                assert!(view.remaining_ttl.unwrap() > TTL);
                client.delete(&map, &key).await?;
                assert!(client.get(&map, &key).await?.is_none());
            }
            Ok(())
        }
    })
    .await?;
    if let (Ok(commands), Ok(survivor)) = (env::var("HAZELCAST_CLUSTER_COMMANDS"), env::var("HAZELCAST_TEST_SURVIVOR"))
    {
        let mut client = Client::connect(&address, "dev").await?;
        let original = client.connected_member();
        client.ping().await?;
        let mut command = fs::OpenOptions::new().write(true).open(commands).unwrap();
        writeln!(command, "stop-first")?;
        let deadline = Instant::now() + Duration::from_secs(15);
        while client.probe().await.is_ok() {
            assert!(Instant::now() < deadline, "first fixture member did not stop");
            sleep(Duration::from_millis(50)).await;
        }
        client.ping().await?;
        assert_eq!(client.active_address(), survivor);
        assert_ne!(client.connected_member(), original);
        while !client.partition_owners().iter().all(|owner| *owner == Some(client.connected_member())) {
            assert!(Instant::now() < deadline, "survivor did not assume ownership");
            client.ping().await?;
            sleep(Duration::from_millis(50)).await;
        }
    }
    Ok(())
}

async fn java_verify(map: &str) -> Vec<String> {
    let commands = env::var("HAZELCAST_FIXTURE_COMMANDS").unwrap();
    let output = env::var("HAZELCAST_FIXTURE_OUTPUT").unwrap();
    let offset = fs::metadata(&output).unwrap().len() as usize;
    let mut stdin = fs::OpenOptions::new().write(true).open(commands).unwrap();
    writeln!(stdin, "verify {map}").unwrap();
    let end = format!("VERIFIED {map}");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let bytes = fs::read(&output).unwrap();
        let new_output = String::from_utf8_lossy(&bytes[offset..]);
        if new_output.lines().any(|line| line == end) {
            return new_output.lines().filter_map(|line| line.strip_prefix("VALUE\t")).map(str::to_owned).collect();
        }
        assert!(Instant::now() < deadline, "Java fixture did not finish verify {map}");
        sleep(Duration::from_millis(50)).await;
    }
}

fn java_row(lines: &[String], key_type: &str, key: &str, value_type: &str, value: &str, partition: i32) {
    let expected = format!("{key_type}\t{key}\t{value_type}\t{value}\t{partition}");
    assert!(lines.contains(&expected), "Missing Java row {expected:?} in {lines:?}");
}

#[tokio::test]
async fn official_java_interop_preserves_opaque_values() -> Result<()> {
    let Some(address) = configured("HAZELCAST_TEST_ADDRESS") else {
        return Ok(());
    };
    let Some(fixture) = configured("HAZELCAST_FIXTURE_MAP") else {
        return Ok(());
    };
    let rust_map = unique();
    with_cleanup(&address, &[&fixture, &rust_map], {
        let (address, fixture, rust_map) = (address.clone(), fixture.clone(), rust_map.clone());
        async move {
            let mut client = Client::connect(address.as_str(), "dev").await?;
            let originals = [
                ("string", Value::String("Java café 🦀".into())),
                ("integer", Value::I32(-42)),
                ("long", Value::I64(4_294_967_301)),
                ("double", Value::Double(-12.5)),
                ("boolean", Value::Boolean(true)),
                ("json", Value::Json("{\"java\":true}".into())),
            ];
            for (key, value) in originals {
                assert_eq!(client.get(&fixture, &string(key)).await?.unwrap().decode()?, Decoded::Known(value));
            }

            let before = collect_keys(&mut client, &fixture, 2).await?;
            assert_eq!(before.len(), 10);
            let java_key = before.iter().find(|key| key.type_id() == -100).unwrap().clone();
            let opaque =
                [(java_key.clone(), -100), (string("compact"), -55), (string("portable"), -1), (string("custom"), 91)];
            let mut baseline = Vec::new();
            for (key, id) in &opaque {
                assert!(before.contains(key));
                let original = client.get(&fixture, key).await?.unwrap();
                assert!(matches!(original.decode()?, Decoded::Opaque {type_id, bytes}
                    if type_id == *id && bytes == original.as_bytes()));
                baseline.push(original);
            }
            assert!(client.list_maps().await?.contains(&fixture));
            assert_eq!(collect_keys(&mut client, &fixture, 2).await?, before);
            for ((key, _), original) in opaque.iter().zip(baseline) {
                assert_eq!(client.get(&fixture, key).await?.unwrap().as_bytes(), original.as_bytes());
                assert!(client.set_ttl(&fixture, key, UPDATE_TTL).await?);
                let entry = client.entry_view(&fixture, key).await?.unwrap();
                assert!(entry.remaining_ttl.unwrap() > TTL);
                assert_eq!(entry.value.as_bytes(), original.as_bytes());
                assert_eq!(client.get(&fixture, key).await?.unwrap().as_bytes(), original.as_bytes());
            }
            let verified = java_verify(&fixture).await;
            java_row(
                &verified,
                "JavaValue",
                "JavaValue[text=opaque-key]",
                "JavaValue",
                "JavaValue[text=opaque-value]",
                client.partition_for(&java_key),
            );
            java_row(
                &verified,
                "String",
                "compact",
                "CompactValue",
                "CompactValue[number=17, text=record]",
                client.partition_for(&string("compact")),
            );
            java_row(
                &verified,
                "String",
                "portable",
                "PortableValue",
                "PortableValue[number=71]",
                client.partition_for(&string("portable")),
            );
            java_row(
                &verified,
                "String",
                "custom",
                "CustomValue",
                "CustomValue[number=91]",
                client.partition_for(&string("custom")),
            );
            for (key, _) in opaque {
                client.delete(&fixture, &key).await?;
                assert!(client.get(&fixture, &key).await?.is_none());
            }
            assert_eq!(java_verify(&fixture).await.len(), 6);

            client.create_map(&rust_map).await?;
            let keys = [
                string("rust"),
                Value::I32(3).encode()?,
                Value::I64(3).encode()?,
                Value::Double(-7.5).encode()?,
                string("flag"),
                string("json"),
            ];
            for (key, value) in keys.iter().zip(values()) {
                client.set(&rust_map, key, &value, TTL).await?;
            }
            let rows = java_verify(&rust_map).await;
            assert_eq!(rows.len(), 6);
            for (key, (key_type, key_text, value_type, value_text)) in keys.iter().zip([
                ("String", "rust", "String", "Rust café 🦀"),
                ("Integer", "3", "Integer", "-124"),
                ("Long", "3", "Long", "4294967309"),
                ("Double", "-7.5", "Double", "-12.5"),
                ("String", "flag", "Boolean", "false"),
                ("String", "json", "HazelcastJsonValue", "{\"rust\":[1,true]}"),
            ]) {
                java_row(&rows, key_type, key_text, value_type, value_text, client.partition_for(key));
            }
            Ok(())
        }
    })
    .await
}

#[tokio::test]
async fn reconnect_retries_a_read_once_and_reports_an_unconfirmed_write() -> Result<()> {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    let Some(address) = configured("HAZELCAST_TEST_ADDRESS") else { return Ok(()) };
    let map = unique();
    let key = string("forwarded-write");
    let value = Value::String("written exactly once".into());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let proxy_address = listener.local_addr()?;
    let cut_next = Arc::new(AtomicBool::new(false));
    let cuts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let proxy = tokio::spawn({
        let (cut_next, cuts, address) = (cut_next.clone(), cuts.clone(), address.clone());
        async move {
            while let Ok((mut client, _)) = listener.accept().await {
                let mut server = TcpStream::connect(&address).await.unwrap();
                let (mut client_read, mut client_write) = client.split();
                let (mut server_read, mut server_write) = server.split();
                let cut = tokio::select! {
                    biased;
                    cut = async {
                        let mut buffer = [0; 8192];
                        while let Ok(length @ 1..) = client_read.read(&mut buffer).await {
                            server_write.write_all(&buffer[..length]).await.unwrap();
                            if cut_next.swap(false, Ordering::SeqCst) {
                                cuts.fetch_add(1, Ordering::SeqCst);
                                return true;
                            }
                        }
                        false
                    } => cut,
                    _ = tokio::io::copy(&mut server_read, &mut client_write) => false,
                };
                if cut {
                    client_write.shutdown().await.unwrap();
                    // Give the forwarded request time to finish without forwarding its reply.
                    sleep(Duration::from_millis(100)).await;
                }
            }
        }
    });
    let result = async {
        let mut client = Client::connect(proxy_address, "dev").await?;
        let mut direct = Client::connect(&address, "dev").await?;
        direct.create_map(&map).await?;
        cut_next.store(true, Ordering::SeqCst);
        assert!(matches!(client.set(&map, &key, &value, Duration::ZERO).await, Err(Error::UnknownWriteOutcome)));
        assert_eq!(cuts.load(Ordering::SeqCst), 1);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(stored) = direct.get(&map, &key).await? {
                assert_eq!(stored.decode()?, Decoded::Known(value.clone()));
                break;
            }
            assert!(Instant::now() < deadline, "forwarded write did not reach the server");
            sleep(Duration::from_millis(20)).await;
        }
        client.ping().await?;
        cut_next.store(true, Ordering::SeqCst);
        assert_eq!(client.get(&map, &key).await?.unwrap().decode()?, Decoded::Known(value));
        assert_eq!(cuts.load(Ordering::SeqCst), 2);
        direct.destroy_map(&map).await
    }
    .await;
    proxy.abort();
    result
}
