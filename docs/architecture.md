# Architecture

- `src/renderer` holds React views and Zustand stores. The editor uses
  Monaco's plain-text mode for notes and large JSON values. Smaller value
  drafts use native input controls. The sidebar lists profiles, live key scopes
  and saved notes.
- `src/shared` defines the domain, request schemas and desktop API.
  `src/tauri/main.tsx` connects the API to Tauri.
- `src-tauri/src` contains the desktop shell, IPC handlers, SQLite repositories,
  profile service, vault, connection supervisor, activity logger and updater.

The main workspace keeps tab order and pinning per split. SQLite stores the
layout, note drafts and settings. A saved note has its own identity, folder,
tags and optional profile assignment. On a page reload the renderer subscribes
to connection events and reads the supervisor's current connection states.
Rust discards the old page's cursors and read sessions and returns its
in-memory tab layout. This restores value tabs with exact key bytes, group,
position and pinning. The recovery layout lives for one CacheG process.
Values and key edit drafts are fetched or created anew.

The tab, sidebar and workspace each have a Reload fallback that remounts the
affected interface. On macOS the shell also reloads a terminated web content
process. Another termination within ten seconds reloads only after a ten-second
wait.

The supervisor owns one client task for each saved profile, with a shared
five-second attempt deadline and a ten-connection limit. A disconnect, deletion
or endpoint or password edit cancels the task. Health probes detect drops.
Every sidebar profile row has Connect or Disconnect, including during an
attempt. The row selects the profile and the gear opens its settings. Enter
and double-click select the row. Pending profile edits guard Connect.
Connection failures appear beneath the profile with Retry. Disconnect
during an attempt cancels it without leaving an error. Opening a recent
profile on Welcome connects and opens its Keys tab.
Connections close after 300 seconds of inactivity by default. The sidebar
row tooltip reports the idle duration after this happens. Setting the timeout
to zero disables idle closing. Tests use temporary clients with the same capacity limit and protocol
handshakes. The current Memcached driver requires an IPv4 endpoint. Redis and Valkey identify themselves through HELLO
and INFO when allowed. CacheG can connect when an ACL denies metadata commands,
with version or mode shown as unavailable when it cannot confirm them.

## Keys workspace

The sidebar expands a connected profile to show its catalog. Redis and
Valkey use `INFO keyspace` for database counts and always show the profile's
database. When INFO is denied, the sidebar shows just that database with an
unknown count. Hazelcast shows maps. Memcached shows keys directly and labels
the crawler output as a snapshot. Expanding a database or map starts its key
listing. The row label opens the scoped Keys tab and its chevron expands it.
The sidebar groups Redis, Valkey and Memcached names at colons. Search
filters the loaded names and reveals their ancestors without starting a read.
The saved library uses the same virtualized tree. Its keyboard navigation
works by row index, including when a destination row is outside the viewport.

Keys tabs are scoped to a profile and its database or map. Their display
preferences and scope use the normal workspace layout. A restored tab prompts
for a connection. Searches, loaded names, selected keys and metadata live in
memory. A sidebar key opens its own tab beside the active tab. Clicking the same
connection, scope and exact name focuses the existing tab. The sidebar
highlights the active key from either a value tab or the inline details pane.
Value tabs and selected key names are excluded from disk snapshots.

The renderer shares a listing by profile, scope, pattern and type. Sidebar
and tab consumers of the same listing request pages from the same cursor.
Collapsing, stopping or closing releases that consumer. When the last
consumer leaves, the supervisor cancels outstanding work and drops the
transport. A collapsed sidebar keeps the loaded snapshot for search. It
starts a fresh cursor when reopened if the previous load was interrupted.
Different scopes and filters use independent cancellable Rust sessions, with
up to 32 registered listings and 32 value sessions per profile. Disconnect
clears them all. Redis, Valkey and Hazelcast metadata reads reuse a
profile-scoped transport. Redis and Valkey select the active database before
each metadata request. The next read reopens a dropped metadata transport.

- Redis and Valkey use SCAN with MATCH and TYPE. The database number applies to
  the tab's requests. The tree groups byte names at literal colons and combines
  single-child paths. The viewport requests TYPE and PTTL for visible keys.
  The table requests TYPE, PTTL and sampled MEMORY USAGE for visible keys.
  Selection also requests a memory estimate where available.
  SCAN covers the connected Redis or Valkey endpoint. In cluster mode this is
  the connected node. The database picker uses the read-only `INFO keyspace`
  snapshot to list databases with keys and their counts. Choosing a listed
  database starts an unfiltered search there. The number input works with or
  without INFO access. An exhausted, unfiltered listing with zero keys reports
  that the selected database is empty. An exhausted filtered listing with zero
  matches offers to clear the filters. Stopped, failed and incomplete listings
  retain their own status.
- Plain Redis and Valkey search text matches a name substring. A backslash
  in plain text is literal. Input containing `*`, `?`, `[` or `]` is sent
  as a Redis glob. For example, `*\**` finds a literal asterisk anywhere
  in a name. Glob matching is case-sensitive and uses exact key bytes.
- Memcached reads `lru_crawler metadump all` line by line and applies a
  case-sensitive name substring filter locally. The dump is a snapshot that can
  miss keys during activity. Rows append in arrival order during the first load.
  At its first pause, stop, error or completion, the tab groups the loaded
  names at literal colons and shows counts. Later loads merge new keys into
  these groups while keeping expanded prefixes and the current scroll anchor.
  A dedicated socket keeps other commands available. The tab can open a typed
  text or Base64 name if the crawler is unavailable or busy. Opening
  uses metadata-only metaget, with snapshot metadata as a fallback when
  available. The running server's meta protocol may reject very long binary
  names even when the dump can represent them.
- Hazelcast lists distributed maps, then walks the selected map's partitions
  through the existing gateway and cursor. The bytes of a serialized key,
  including the HeapData header, are preserved. Entry-view metadata supplies
  TTL and serialized size when the server provides an entry view. On-screen
  table rows show the serialized key type. TTL and size require an entry view
  that transfers the value, so they appear only in the selected key details.
  Hazelcast keys stay ungrouped.

Each load publishes keys progressively until about 2,000 new names are shown,
the listing finishes, the cap is reached or the user presses Stop. The tab
distinguishes an active search, a pause with more available and a complete
listing. The renderer clamps the virtual viewport in both directions, including elastic
scrolling and a shrinking list. It merges newly sorted Redis and Valkey
batches into the existing order, and represents contiguous leaves as ranges.
Groups show how many loaded keys they contain. A listing stops at 100,000
unique keys or 16 MiB of raw names. Plain names display directly. Ambiguous
names use a quoted form that distinguishes literal escapes from control bytes.
The selected key's Base64 field exposes its exact name, including invalid UTF-8.
The Keys IPC transfers exact value bytes as Base64 on reads and keeps drafts and
read snapshots in memory. Writes use a separate validated request.

The viewport and key details use the same TTL formatting. Remaining time
shows up to two nonzero units from days, hours, minutes and seconds. A
positive fractional second rounds up. Visible expiry labels update once a
second. A known deadline within 60 seconds shows **Expiring soon**. An elapsed
deadline shows **0 s · Expired** until the server confirms the key state.

Table is the initial view for keys and values across the four servers.
Choosing List/Table or Plain/Table updates the tab and sets the respective
default for new tabs. Values without a table use their text or byte viewer.
The key table uses resizable columns and virtualizes rows in the same listing
as the List view. Memcached time and item size come from the dump snapshot.
Clicking a header sorts the loaded keys. Each column can also filter them.
Name contains matches the shown text, including escaped or hexadecimal
names. Type, remaining time and size filters combine with the name filter
using AND. Time comparisons use finite remaining time. No expiry selects
persistent keys. The table shows matches out of the loaded count and
offers to load more when a filtered page is empty. Switching views
retains the current table filters and sort. Starting a new search resets
both. Table filters leave server-side search unchanged.

Redis and Valkey read missing metadata for the loaded keys while a detail
sort or filter is active. The renderer sends one batch at a time on the
existing profile connection, yields between calls and gives visible rows
and key opens priority. Batches contain up to 32 names for type and expiry
or 16 for size. Only a size sort or filter requests off-screen sizes.
Stop details and errors retain the completed reads and show the number
still pending, with a way to continue. Switching to List, clearing the
detail sort and filters, starting a new search, closing the tab or
disconnecting cancels queued work. A reply already in flight is ignored
after cancellation.

While detail reads arrive, the table updates cells and progress. It
reapplies membership and order together when the sweep finishes, stops
or fails, and keeps the first visible key in place if it still matches.
Known values sort first in either direction. Missing or unavailable
values sort last in arrival order and fail detail filters. A key reported
missing reads Gone. A key whose recorded expiry has elapsed also fails
detail filters. TTL reads store an expiry timestamp calculated when the
reply arrives. Comparison uses the time when a filter is applied or reapplied, or when
new keys are added to the table. The table does not reorder as the clock
advances. Memcached
uses snapshot metadata, and Hazelcast uses the serialized key type.


## Key table previews

The Columns control can add a value preview and fields discovered in JSON
objects. Each tab keeps its choices for as long as it stays open, including
across searches. Choices and field labels live in renderer memory. Reopening
the tab starts with the standard columns. Opening the Columns control alone
does not read values.

Preview columns read visible loaded keys first. Find JSON fields and sorting
or filtering a value column check the loaded list. A sweep reports how many
keys it checked and can pause or continue. Sort and filter results settle
together after the sweep pauses or ends. Text and exact decimal comparisons
use the same operations as the value table. The value preview column compares
the displayed prefix or sample before its label. A JSON field is Missing only
if a complete JSON object was checked and the field was absent. Field cells
are blank for confirmed non-object values, including collection samples. A
truncated or uninspectable JSON prefix keeps its unknown or skipped status. Repeated names have distinct columns by
occurrence. Up to 100 fields with names of at most 256 UTF-16 units can be
discovered and up to 16 displayed.

Each batch has at most 32 loaded names and uses a connection separate from
listing, metadata and selected-key reads. The renderer yields between batches
and prioritizes key opens and visible metadata. Stop prevents scheduling
more batches and ignores an in-flight reply. A bounded exchange already sent
may finish. Replies are associated with the exact key bytes and current
listing. Editing, deleting or reloading invalidates the affected preview.

Redis and Valkey use GETRANGE with a 1 KiB prefix and one extra byte to detect
truncation. For collections they sample up to four items from one scan or
range. HSCAN and SSCAN counts are advisory. The collection decoder stops at
a 1 KiB bulk item or 16 KiB reply limit and skips oversized replies. Memcached
checks the size before asking for the body and checks the resulting length
again. Hazelcast checks the entry-view frame's announced size before
allocating the serialized value. Both skip values over 1 KiB. A Memcached race
or a Hazelcast entry view can still cause the server to send a larger response.
Collection commands can also construct larger responses on the server. These
reads share server CPU, network and scheduling with other clients, and do not
provide a latency guarantee.

The per-listing renderer preview budget is 48 MiB of accounted storage for
text, field cells and their bookkeeping. Status records are bounded separately
by the 100,000-key listing cap. The budget is independent of browser heap
overhead. Keys whose samples would exceed it are reported as skipped. Samples
are live, non-atomic reads of the loaded list.

## Key values

Selecting a key in the list or table opens a resizable details pane with its
name, type, TTL, size and value. Reload compares the last observed type and
reports a missing or changed key. A later reload can open the new type. These
are live reads. Same-type replacements and changes between collection pages
can affect the result.

Redis and Valkey use bounded GETRANGE after STRLEN. Hashes, sets and sorted sets
use HSCAN, SSCAN and ZSCAN with deduplication. Lists use LRANGE slices and
streams use XRANGE with an exclusive continuation ID. A page requests about 64
items. SCAN can return a larger batch. Each Load more requests up to eight
pages and pauses after at least 256 new rows, completion or a read limit.
Collection counts are server estimates taken while paging. The shared virtual
table fills the details pane, projects filters and sorting over loaded rows and
opens the complete retained item on selection. JSON strings and field names display as plain text. Copy buttons write full
retained text, decoded JSON strings, exact JSON tokens or hex bytes to the
clipboard. Omitted or partial cells have no copy button. Keyboard focus and
row selection reveal the controls, with only the focused row's copy buttons
in the Tab order. The selected item presents labelled, coloured parts and
uses the large value viewer when a part exceeds the inline colour limits.

A hidden value tab releases its retained read and stops the Rust session.
A dirty draft or pending write keeps its editor and snapshot alive. Returning
to a tab reads the value again and loads previously opened collection pages
as needed. The tab keeps its view, filters, sort, scroll offset and a bounded
identifier for its selected item. Number cells compare their original decimal tokens for
sort and for less-than, more-than and inclusive between filters. Text filters
support contains, exact, prefix and suffix comparisons. JSON objects use one row per field, including
duplicates. Arrays of objects use columns in first-seen order, with a separate
column for repeated names.

Automatic single-value reads are limited to 64 KiB. Redis and Valkey show a
prefix for larger strings. Memcached checks metaget size and flags before
requesting the body and checks the response length again. Hazelcast checks the
announced frame size before allocating a value. A deliberate full read is
available through 2 MiB. Hazelcast's Hex view includes the complete HeapData
header. Non-zero Memcached flags are shown without interpreting the client
encoding.

Collections retain up to 10,000 rows or 8 MiB of encoded value data and scan
identities, with a 256 KiB raw display limit per row. The Redis-family decoder
also bounds each reply to 8 MiB of retained protocol bytes and 32,768 nodes.
It can discard up to 512 MiB of oversized bulk bodies per reply in bounded
chunks within the request deadline. Such cells report the omitted size.
Replies beyond those limits end the read and leave completed rows available.
JSON tables also cap columns at 100. Formatting uses JSON source tokens so
numbers, escapes, member order and duplicate names survive. Formatting has a
4,194,304 UTF-16 code-unit output limit, 64 levels and
50,000 nodes. Valid JSON that exceeds those formatting bounds can be shown
as original text. The text view requires valid UTF-8 unless the server's
serializer provided a decoded scalar.

JSON syntax uses the dark and light theme tokens for properties, strings,
escapes, numbers, booleans, null and punctuation. Native draft inputs keep
selection, undo and composition while a read-only mirror colours their text.
The mirror is hidden during IME composition. It holds up to 32,768 UTF-16
units and 4,096 tokens. Longer JSON, and a cut-off prefix, opens in the
viewport-rendered editor, which colours only the lines in view. A line of
100,000 characters or more stays plain and the view says so. A table cell
colours up to 64 tokens. Tables distinguish field
names, strings, numbers, booleans, null, ISO date strings and binary bytes.
Empty cells with a known empty value read **Empty**. Type badges share one
palette across the sidebar, Keys views, details and create form. The sidebar
uses types from listing snapshots or its existing metadata reads.

Each open value read uses a separate session with a dedicated transport and write snapshot.
Stop, a replacement key, reload, detail or tab close, and disconnect destroy
the current session. The renderer also checks that a reply belongs to the
current read before displaying it. Value sessions share neither the listing
socket nor the metadata socket.


## Key writes and expiry

Writable profiles can create a key, edit a fully read value, change a key's
expiry or delete it. Redis and Valkey support strings, hashes, lists, sets,
sorted sets and streams. A new collection or stream can start with up to 200
items or stream fields, written together or not at all. Each row is limited to
256 KiB and one write to 2 MiB. Repeated hash fields and repeated members are
refused. New stream entries take the server's IDs or increasing explicit IDs.
Streams stay append-only: a new entry is checked against the last ID, and
existing entries cannot be edited. An append does not conflict with entries
that producers add meanwhile. Servers with the JSON.SET command, checked at
connect, also offer the JSON document type (`ReJSON-RL`). CacheG reads and
replaces the whole document and restores its expiry in the same script.
Vector sets are view-only. Time series cannot be shown or created. Hazelcast supports String, Boolean, the primitive numeric
serializers, BigInteger, BigDecimal and JSON. Its editor keeps the Java
serializer. New Hazelcast keys use the String serializer in the selected map.
Memcached supports text, JSON and hex with the original client flags.
Binary byte values use hex. Small valid JSON values open in JSON format with readable indentation. Format retains
number tokens, escapes, member order and repeated fields. Saving a draft
that matches its initial display uses the original source bytes. Replacing
JSON with invalid JSON syntax requires selecting Text. During editing the
editor fills the value area. Conflict review displays the server snapshot.

Writes compare against the displayed read. A conflicting write leaves the
draft open. Review server value and keep draft reads a new snapshot before
enabling Overwrite. Reviewing lists shows the current item at the original
index. Cancel is the default when confirming the deletion of a key or an
item. Selection changes, reloads, tab close, disconnect and window close ask
before discarding changed drafts. The in-app dialog defaults to Keep editing.
Read-only profiles show their status alongside the key controls. Connected
writable profiles show **New key** on their server, database and map rows and
in the Keys tab, including its empty state. Redis and Valkey server rows
target the profile database. A Hazelcast server without maps prompts for a
destination map name, up to 256 UTF-16 units. **New map** asks for one on a
server that already has maps. The create form uses the selected
destination and existing write guards. After confirmation, the sidebar opens
the scope and any colon-delimited folders, scrolls to the new key and
highlights it while its value opens. The sidebar menus expose the same
guarded create and delete actions.
Copy name copies text when it can be represented faithfully, and the decoded
name of a Hazelcast key when its type is known. Other names copy as hex.
A confirmed write updates loaded listings and refreshes value and metadata
reads for that scope. An observed expiry is verified with the server before
the key is removed from loaded views. Unconfirmed writes are never retried.

- **Redis and Valkey.** A dedicated connection starts WATCH before the
  initial read and retains it through all collection pages. The mutation
  runs in EXEC on that connection. A one-key script checks key type and
  item identity and performs multi-command changes together. SET KEEPTTL
  retains a string's deadline. In-place collection changes retain the key's
  deadline while the key exists. HSETEX KEEPTTL preserves a hash field's own
  expiry. Older servers can edit persistent fields. An expiring field
  requires HSETEX with KEEPTTL. PEXPIRETIME shows the server's absolute
  deadline when available. Only an estimate is shown if access to that
  command is denied or the server lacks it. Redis 6.2 is the oldest supported
  Redis release for writes. It checks the second command by issuing a no-op
  against an absent key or member before performing the first mutation.
  Collection creation with a TTL needs TYPE, the collection add command and
  PEXPIRE. List removal needs TYPE, LINDEX, LPOS, LSET and LREM. Set renames
  need TYPE, SISMEMBER, SADD and SREM. Sorted set renames need TYPE, ZSCORE,
  ZADD and ZREM. Streams need XADD. JSON needs JSON.GET, JSON.SET, PTTL and
  PEXPIRE. These scripts need EVAL and access to the key. Existing-key
  writes also need WATCH, MULTI, EXEC and access to the relevant read commands.
- **Memcached.** Reads take the value and CAS token from the same response.
  CacheG brackets remaining expiry with the server's clock to identify its
  absolute deadline at one-second resolution. Binary ADD, REPLACE and DELETE
  let the server check absent keys or CAS tokens. REPLACE preserves the
  previous flags and submits the observed absolute expiry. CacheG checks for
  an external touch just before the CAS. A touch between that check and the
  write can still change the deadline without changing CAS. A server that
  disables the binary protocol is detected with a version probe before
  dispatch. Text-safe names can use text ADD and CAS; deletion uses meta
  delete with the CAS token. Classic CAS also preserves wide flags on
  text-safe names. Binary names require the binary protocol and 32-bit flags
  for create or replace. Meta SET can remove an existing item after an
  allocation failure, so CacheG avoids it for this fallback.
- **Hazelcast.** PutIfAbsent protects creation. For existing entries CacheG
  takes a leased key lock, checks the entry's serialized value, revision and
  expiry, then uses ReplaceIfSame, RemoveIfSame or SetTtl. Replacement resets
  expiry to the map default on Hazelcast 5.7. CacheG restores the remaining
  TTL under the same lock. The absolute expiry and idle deadline can move.
  If replacement succeeds and expiry restoration is interrupted or refused,
  the replacement can retain the map's default expiry. The map's idle policy
  remains independent of TTL. The protocol cannot combine the two requests.

The TTL editor starts with the current remaining time. It takes an amount in
seconds, minutes, hours or days, with milliseconds available for Redis,
Valkey and Hazelcast. A fractional amount must convert exactly to a positive
whole count of the server's time unit. The expiry preview and observed
deadline use local time. Removing an expiry is a separate choice. Memcached interprets protocol expiry
values over 30 days as absolute Unix time. CacheG converts long durations using
the server clock and checks the 32-bit date range first.
## Command console

Redis, Valkey and Memcached have a console tab, opened from the menu of a
server or database row and from the Keys tab. Hazelcast has none. Each tab owns
one server connection, opened with the first command, so a slow or blocking
command holds up nothing else. At most eight consoles can be open per
connection.

- **Running.** Enter runs the caret line, or each selected line in order until
  one fails. Quoting follows redis-cli, including `\xNN`. An unclosed quote is
  refused. Memcached values are written on the same line, as in
  `set key flags expiry "value"`. Rust computes the length and refuses control
  bytes in keys and arguments.
- **Limits.** 128 KiB and 256 arguments per command, 256 KiB, 4,096 nodes and
  16 levels per reply, and 30 seconds. A reply over a limit is reported as cut
  and the connection is replaced. SELECT is kept for the new connection.
- **Stop** closes the connection. A write that was stopped, cut or lost is
  reported as unknown and is never sent again.
- **History** holds 200 commands per tab in memory. Lines that can carry a
  password are left out and shown by their first word. Console and summary tabs
  are not restored after a restart.

The rules run in Rust on the parsed command. Only listed commands are
accepted.

- **Read-only connections** refuse every command outside the read lists. For a
  listed read they also ask the server with COMMAND INFO, subcommand included,
  and send it only if the server marks it `readonly`. If the answer is missing,
  unclear or comes from a module, the command is refused. PING, INFO and SELECT
  carry no such mark and are always allowed. Memcached uses a fixed list:
  get, gets, mg, me, stats and version. The mg flags N, R and T and
  `stats reset` count as writes.
- **Confirmation.** Settings holds one list for Redis and Valkey and one for
  Memcached under **Ask before running**. Any command the console can run can be
  added, with its subcommand where it has one, and any entry can be removed. The
  defaults are DEL, UNLINK, FLUSHALL, FLUSHDB, SHUTDOWN, SWAPDB, REPLICAOF,
  FAILOVER, saves, every CONFIG, ACL, CLIENT, CLUSTER, SCRIPT, FUNCTION, SLOWLOG,
  MEMORY and DEBUG operation that is not a read, and XGROUP DESTROY, DELCONSUMER
  and SETID. For Memcached they are delete, md, flush_all and `stats reset`.
  Rust reads the saved list for each command, so a change applies to open
  consoles. A list that is missing, unreadable or holds an unknown command counts
  as the defaults. An empty list is a valid choice. The list only decides what
  asks. It never makes a refused command run or lets a write through on a
  read-only connection. A confirmation covers one exact command in one console,
  once, for 60 seconds.
- **Refused.** Commands that take over or change the connection, such as
  MONITOR, SUBSCRIBE, HELLO, RESET and CLIENT REPLY. AUTH, because the profile
  holds the login. MULTI and WATCH, because every command runs on its own.
  Scripts and functions, because they can hide other commands. CONFIG GET
  returns only five harmless settings.

RENAME, expiry commands and commands that remove part of a key, such as HDEL, run
without a confirmation unless the user adds them.

## Server summary

The summary tab reads the server when it opens and on Refresh. Redis and Valkey
values come from INFO, Memcached values from stats. Hazelcast shows its members
and the sizes of the first 16 maps. A value that the server denies or does not
give is shown as **Not available**.

