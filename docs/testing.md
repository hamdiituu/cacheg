# Testing

Run these from the repository root. Run Cargo commands serially.

```sh
npm run typecheck
npm run lint
npm test
(cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)
```

The **Quality** workflow runs these checks, the E2E suite and the
installed-server tests on every pull request.

The E2E suite runs the bundled frontend in Chromium against the Rust
`desktop-ipc` example. It covers Welcome, tabs and splits, settings, themes,
profiles and groups, live Redis connections, saved notes, activity and updates.
Sidebar E2E uses Redis to cover connection cancellation and retry, shared
cursors, write and expiry updates, and the 100,000-key listing cap with a
million keys on the server. It measures load and search times and the number
of rendered rows. Valkey, Memcached and Hazelcast tree layouts also run against
controlled IPC replies. The installed-server runner checks their real protocols.

```sh
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/playwright"
npx playwright install chromium
npm run build:frontend
(cd src-tauri && cargo build --example desktop-ipc)
npm run test:e2e
```

Each test owns a temporary data directory and a file-based test key. Relaunch
reuses that directory only within the test. Update tests use loopback servers.
Chromium tests cover the renderer and Rust handlers. Verify native window
events, system dialogs, the OS vault and platform packaging separately.

To use an installed Chromium browser, run `CACHEG_E2E_CHANNEL=chrome npm run test:e2e`.
Without this setting, Playwright uses its bundled Chromium.

## Installed-server tests

Run `python3 scripts/test-servers.py` from the repository root. The runner
checks listeners with `lsof` and starts its own fixtures on free IPv4 loopback
ports. It stops the fixtures on exit, test failure or interruption. It skips
each unavailable server and prints a summary. No server is downloaded.

| Server | Fixture location |
| --- | --- |
| Redis | `redis-server` on PATH or `CACHEG_REDIS_SERVER` |
| Valkey | `valkey-server` on PATH or `CACHEG_VALKEY_SERVER` |
| Memcached | `memcached` on PATH or `CACHEG_MEMCACHED` |
| Hazelcast | `src-tauri/.server/hazelcast-5.7.0.jar` or `CACHEG_HAZELCAST_JAR` |

The runner uses `openssl` to generate temporary TLS test certificates and Java
17 or newer for the Hazelcast fixture. The previous ignored
`hazelcast-trial/.server/hazelcast-5.7.0.jar` location is recognized while
moving local setups. Chromium E2E starts a loopback Redis process when available.

The Keys browser test uses a read-only profile, real Redis database and type
filters, virtual rows, exact binary names, and a deliberately delayed page
response after Stop. A Memcached browser test covers busy and refused messages
and opening a typed binary name. Key edit E2E covers draft validation and
preservation on conflict, deliberate overwrite, TTL actions, read-only controls,
and cancellation of destructive actions and navigation.

The browser exercises the Redis table at the 100,000-row cap and verifies
completed metadata filters against a fixed 100-key prefix. The real-server
runner measures the full metadata sweep without Chromium tracing.

The installed-server runner checks Redis and Valkey database counts, browsing
with INFO denied, and concurrent listing requests for the same profile with
different filters. It also covers the following.

- Redis and Valkey filter and inspect binary names and distinguish NOPERM.
- A loopback RESP fixture returns duplicate SCAN names, stalls pages, and drops
  connections to verify deduplication and cancellation on the transport.
- Memcached runs with 256 MiB for one million keys. The test checks zero
  evictions, a refused dump, an active crawler, metadata latency during a dump,
  and another dump after cancellation.
- Hazelcast serves 12,002 keys from a map in each topology. The tests verify
  complete paging and ownership across one and two members, with opaque names.

The million-key tests run serially. They print seeding time, the time to exhaust
the cursor while retaining a filtered subset, and time to reach the list cap.
The runner samples peak resident memory for the Rust IPC test process and the
server on macOS and Linux. This measurement excludes the renderer.

The live Redis browser spec also fills the 100,000-key cap with 16,000,000 raw
name bytes and expands the group. Chromium tracing reports the longest
renderer main-thread task while loading, expanding, sorting and scrolling. The test samples
JavaScript heap and backing storage at each load boundary. The server runner
separately samples IPC test process and server RSS. A loopback TCP relay in
the server tests verifies metadata socket reuse, database switching, failure
on a dropped socket and recovery on the next request.

The Memcached browser specs hold a dump open across pages to check pointer
stability, grouping at the first pause, and scroll anchoring when a later
load splits an expanded prefix. They also cover grouping on Stop, error and
completion. The connection browser specs verify that profile dots and their
accessible descriptions follow connection status across selection changes. The
100,000-key snapshot test verifies that opening the full group stays
virtualized and measures renderer tasks during expansion. TTL unit
tests cover unit boundaries, fractional seconds, zero and expired keys.

The browser table tests cover restart persistence, exact binary names,
combining and clearing filters, loaded and pending counts, and empty results
with more keys available. Tests count metadata requests and exercise
cancellation on Stop, filter and sort clearing, view change, search,
tab close or disconnect, and continuation after an IPC failure.

The million-key Redis and Memcached fixtures use mixed type, expiry
and size data and apply the detail predicates up to the listing cap.
The runner prints the elapsed time, longest batch or snapshot page,
concurrent command latency, and sampled resident memory. The real-server
Chromium benchmarks print renderer task lengths and sampled heap with
backing storage. They drive the existing Load more control as soon as a
part pauses. Test-scoped teardown closes the fixtures on failure and
timeout. Run the two million-key specs serially. Timings are measurements,
and virtualization is checked by counting the rendered rows.


The value-pane browser suite checks Text, JSON and Hex, per-tab view persistence,
both key entry points, filtering, sorting, keyboard selection, resizing, paging,
Stop, vanished keys, type changes and delayed wrong-key replies. The server
runner checks all six Redis and Valkey value types, binary payloads, a 9 MiB
item inside a list, ACL refusal, TLS and loss of a value socket. It checks
Memcached flags and Hazelcast serialized values against the real fixtures,
including the size gates for full reads. The Redis and Valkey benchmarks each
seed a one-million-member set and a 100 MiB string, then report paged read and
Stop latency, prefix read latency and sampled RSS. Throughput and RSS are
measurements. The runner applies an overall 15-minute timeout and tears down
fixtures on timeout as well as on normal exit and failure.


The write fixtures exercise Redis and Valkey strings and all editable
collection types, including list movement and hash field expiry. They check
Memcached CAS, client flags, exact expiry, binary data and an oversized replace.
Hazelcast writes cover each editable serializer, conditional replacement and
removal, and lease-protected expiry changes. A loopback relay cuts connections
after write dispatch to verify the unknown result and absence of automatic
retries. The runner creates every Redis and Valkey collection and stream with
several items and checks refused batches leave no key. JSON documents run on a
stand-in module (`src-tauri/tests/c`) compiled with `cc` and loaded into the
local Valkey build, because neither server includes the JSON type. The real
RedisJSON module and Redis 8 builds with JSON are untested. An ACL fixture checks Redis and Valkey server-side permission denial.
The Hazelcast Community fixture and unauthenticated Memcached fixture do not
provide a server ACL mode for equivalent permission tests.


Key preview browser tests check opt-in reads, column discovery, exact numeric
filters, progress, Stop, per-tab choices and the row after saving an edit.
Editor cases cover untouched JSON source bytes, formatting, deliberate Text
selection, pane resizing, duration units and the in-app discard dialog.
The installed-server runner checks previews on all four server types,
including skipped oversized values and text-only Memcached. Its Redis
100,000-key test lists the keys, reads IPC batches and applies an exact
integer field predicate. It reports the sweep time, sampled IPC and server
RSS, and concurrent PING p95 and maximum. These measurements do not depend
on browser timing.

The Redis 6.2 write test substitutes a missing ACL-check function in the
production script while running against the installed Redis. It checks
successful writes and command refusal before mutation. A separate Memcached
fixture starts with `-B ascii` and exercises guarded create, replace, expiry,
delete, and preservation of the previous item after an oversized CAS.


Connection discovery tests use empty Redis and Valkey fixtures, populate only
database 3, and verify the INFO-denied ACL fallback. The fixtures cover plain
name matching, escaped glob characters and literal backslashes. Browser
coverage checks the post-save Connect action, the dirty form's disabled
Connect message, one-click database selection, clearing an empty search,
and Retry after a failure with quiet cancellation.

A separate Chromium benchmark pages through 100,000 real Redis keys, then
filters their JSON field using the table. It samples JavaScript heap and
backing storage before, during and after the sweep. The real-server runner
measures IPC and server RSS and the wait observed by another Redis client.

The key colour unit tests check source-preserving tokenization, incomplete and
invalid JSON, escapes, large numeric tokens, table kinds and 4.5:1 contrast on
both themes' default, hovered and selected surfaces. The Chromium tests
exercise both palettes, native draft undo and IME, blank preview fields and
sidebar selection. They open, scroll and edit a 2 MiB Redis JSON document.
The browser reports phase wall time and long tasks starting at 50 ms, with
an upper bound of 120 ms per measured task. Creation coverage includes the
server, database and map rows, the Keys toolbar and empty state, a 180 px
sidebar, the new key selection and read-only gating. Hazelcast destination
selection uses controlled IPC replies. The installed-server runner separately
checks the real Hazelcast writes.

Console tests run on real Redis, Valkey and Memcached servers. They check exact
bytes both ways, a cut 3 MiB reply, a stopped BLPOP while another console works,
FLUSHDB with and without confirmation, denied commands and a lost write. A
loopback relay proves that a read-only console sends no write. Summaries are
read from all four servers, and from Redis and Valkey accounts without INFO. They
also check that the saved confirmation list applies to open consoles, that a
damaged list falls back to the defaults, and that an empty list sends no write
from a read-only console.


The feedback browser specs drive negative and oversized scroll positions in
the key list, sidebar tree, key table and collection views. They exercise
isolated render recovery using an invalid value reply, page reload with a
live supervisor, separate value tabs and guarded bulk closes, read-session
release, remembered views, and exact keyboard and mouse copies. A native
macOS content-process termination test requires a separately launched
development window. The Chromium harness exercises the subsequent page
startup and recovery without opening a native CacheG window.
