# Hazelcast CP2 client

The Rust backend includes a Tokio Hazelcast client. CacheG exposes connection status in the desktop interface. Map operations are exercised by backend tests. The wire layout targets a Hazelcast 5.5 member with default big-endian serialization and cluster-name authentication. Tokio handles TCP and timeouts. The only other direct dependency supplies randomness for the client UUID.

- **Routing.** One authenticated TCP connection in Hazelcast's unisocket mode. Map requests carry their partition ID, and the gateway member invokes the operation on the current partition owner. The cluster-view subscription exposes a partition-owner snapshot for inspection. Reads may retry explicit migrating or wrong-owner responses up to three times with short backoff and new correlation IDs. Key workspace writes disable retries. After a drop the client authenticates again with bounded backoff and subscribes to fresh member and partition views. It can reconnect through an advertised member. A read can retry once after reconnect. A write without confirmation returns `UnknownWriteOutcome` and is never retried automatically.
- **Maps and keys.** `list_maps` filters distributed objects by map service and drops `__` names. Use `create_map` when starting a new map. `key_cursor` and `keys_page` walk the partitions with `Map.fetchKeys`. Retain the cursor between calls and check `has_more` even for empty pages. The member can complete an entire hash bucket in one response, so the cursor retains a single bounded batch's overflow. Requests accept 1–256 keys per page. The cursor is in memory, and a changing or migrating map has no snapshot guarantee.
- **Values and TTL.** Encode keys with `Value::encode`, or reuse the exact `Data` returned by a key page. `get` returns `Option<Data>`, and `Data::decode` exposes the six supported serializers or the type ID and full original bytes. `set` accepts typed values. `set_ttl` and `delete` send the supplied key bytes directly, including opaque keys. Zero TTL means unlimited. Read the estimated remaining TTL with `entry_view`; it uses the local wall clock and the member's entry metadata.
- **Bounds.** Up to 4 MiB per wire frame, 8 MiB and 16,384 frames per message, and four outstanding fragment assemblies. An invocation has a five-second exchange timeout by default. The client serializes requests, leaves backup acknowledgements disabled, and limits support to plain TCP and default serialization. Raw bytes are available for opaque types, including Compact values whose schemas live on the member.

The value pane uses a separate client connection and the entry-view operation
for the value, serialized size and estimated TTL. It checks the entry's frame
length before buffering the body. Values above 64 KiB require a deliberate
read, with a 2 MiB maximum. The pane recognizes primitive numeric serializers,
Java BigInteger and BigDecimal with encoded magnitudes up to 4,096 bytes,
strings, characters, booleans and JSON. Decimal scale is retained as a base-10
exponent. Other payloads appear as exact HeapData bytes with their type ID. Characters
and opaque payloads are read-only. New keys are Strings and values can use any
editable serializer.

The workspace uses PutIfAbsent for creation. Existing-entry writes acquire a
bounded entry lease and compare the observed serialized value, version and
expiry against an entry view taken under that lease. SetTtl uses the same lock
owner as the conditional ReplaceIfSame and RemoveIfSame calls. The member can
expire or evict entries under its own policies. Hazelcast 5.7 replaces the
effective TTL with the map default during ReplaceIfSame. The client restores
the remaining TTL before releasing its lease. This takes a separate member
operation and is approximate. The member's clock, expiry resolution and
processing time can shift the deadline. A failure between the two operations
can leave the new value with the map default. Max-idle continues to apply
independently of TTL.

## Verify

Use [the local server runner](testing.md) to start the one- and two-member Java
fixtures in the `dev` cluster. The tests exercise failover, ambiguous writes,
typed values, opaque data, routing and partition IDs. The Java source is
`src-tauri/tests/java/Fixture.java`.

## References

- [Hazelcast Client Protocol YAML](https://github.com/hazelcast/hazelcast-client-protocol/tree/master/protocol-definitions) for the operation IDs and fields in `Client.yaml`, `Map.yaml` and `custom/Custom.yaml`.
- [Hazelcast Go client](https://github.com/hazelcast/hazelcast-go-client) for the CP2 preamble, authentication and unisocket connection behavior in `internal/cluster`, and map and serialization behavior in `proxy_map.go` and `internal/serialization`.
- [Hazelcast Python client](https://github.com/hazelcast/hazelcast-python-client) for the frame reader and codecs, exception codes, HeapData layout, serialization and Java-derived Murmur3 vectors in `tests/unit/murmur_hash_test.py`.
- [Hazelcast 5.5 member source](https://github.com/hazelcast/hazelcast/tree/v5.5.0/hazelcast/src/main/java/com/hazelcast) for partition forwarding, the Java iterator and hash-bucket boundary behavior, and entry expiry metadata.

The reference repositories use Apache-2.0. The client code is independently written.
