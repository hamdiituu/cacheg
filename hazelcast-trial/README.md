# Hazelcast CP2 trial

A standalone Tokio library for the CacheG map-browsing path. The wire layout targets a Hazelcast 5.5 member with default big-endian serialization and cluster-name authentication. Tokio handles TCP and timeouts. The only other direct dependency supplies randomness for the client UUID.

- **Routing.** One authenticated TCP connection in Hazelcast's unisocket mode. Map requests carry their partition ID, and the gateway member invokes the operation on the current partition owner. The cluster-view subscription exposes a partition-owner snapshot for inspection. Explicit migrating or wrong-owner responses are retried up to three times with short backoff and new correlation IDs. A dropped connection or write timeout can leave a mutation's outcome unknown. Reconnect explicitly. Call `ping` periodically while idle.
- **Maps and keys.** `list_maps` filters distributed objects by map service and drops `__` names. Use `create_map` when starting a new map. `key_cursor` and `keys_page` walk the partitions with `Map.fetchKeys`. Retain the cursor between calls and check `has_more` even for empty pages. The member can complete an entire hash bucket in one response, so the cursor retains a single bounded batch's overflow. Requests accept 1–256 keys per page. The cursor is in memory, and a changing or migrating map has no snapshot guarantee.
- **Values and TTL.** Encode keys with `Value::encode`, or reuse the exact `Data` returned by a key page. `get` returns `Option<Data>`, and `Data::decode` exposes the six supported serializers or the type ID and full original bytes. `set` accepts typed values. `set_ttl` and `delete` send the supplied key bytes directly, including opaque keys. Zero TTL means unlimited. Read the estimated remaining TTL with `entry_view`; it uses the local wall clock and the member's entry metadata.
- **Bounds.** Up to 4 MiB per wire frame, 8 MiB and 16,384 frames per message, and four outstanding fragment assemblies. An invocation has a five-second exchange timeout by default. The trial serializes requests, leaves backup acknowledgements disabled, and limits support to plain TCP and default serialization. Raw bytes are available for opaque types, including Compact values whose schemas live on the member.

## Verify

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test -- --nocapture
./run-tests.sh /path/to/hazelcast-5.7.0.jar
```

The runner uses Python 3 and JDK 17 or newer. It starts the included Java source with the supplied JAR, provisions a one-member cluster and a separate two-member cluster, passes one loopback address for each to Cargo, and closes the fixtures' stdin on exit. All clusters use the name `dev`. The fixture also supports running directly from the crate directory with `java -cp /path/to/hazelcast.jar tests/java/Fixture.java 5701 [5702]`. It prints the seeded map after `READY` and responds to `verify <map>` on stdin with typed values and Java's partition IDs.

For existing clusters, set `HAZELCAST_TEST_ADDRESS` and/or `HAZELCAST_TEST_CLUSTER_ADDRESS` and run `cargo test --test server -- --nocapture`. Tests with unset variables print a skip message. The runner also wires the Java command channel for bidirectional interop and verifies that Rust sees the same opaque bytes after scanning, reading, and changing TTL.

## References

- [Hazelcast Client Protocol YAML](https://github.com/hazelcast/hazelcast-client-protocol/tree/master/protocol-definitions) for the operation IDs and fields in `Client.yaml`, `Map.yaml` and `custom/Custom.yaml`.
- [Hazelcast Go client](https://github.com/hazelcast/hazelcast-go-client) for the CP2 preamble, authentication and unisocket connection behavior in `internal/cluster`, and map and serialization behavior in `proxy_map.go` and `internal/serialization`.
- [Hazelcast Python client](https://github.com/hazelcast/hazelcast-python-client) for the frame reader and codecs, exception codes, HeapData layout, serialization and Java-derived Murmur3 vectors in `tests/unit/murmur_hash_test.py`.
- [Hazelcast 5.5 member source](https://github.com/hazelcast/hazelcast/tree/v5.5.0/hazelcast/src/main/java/com/hazelcast) for partition forwarding, the Java iterator and hash-bucket boundary behavior, and entry expiry metadata.

The reference repositories use Apache-2.0. The trial code is independently written.
