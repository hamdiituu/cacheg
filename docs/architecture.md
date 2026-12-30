# Architecture

- `src/renderer` holds React views and Zustand stores. The editor uses
  Monaco's plain-text mode. The sidebar lists profiles and saved notes.
- `src/shared` defines the domain, request schemas and desktop API.
  `src/tauri/main.tsx` connects the API to Tauri.
- `src-tauri/src` contains the desktop shell, IPC handlers, SQLite repositories,
  profile service, vault, connection supervisor, activity logger and updater.

The main workspace keeps tab order and pinning per split. SQLite stores the
layout, note drafts and settings. A saved note has its own identity, folder,
tags and optional profile assignment.

The supervisor owns one client task for each saved profile, with a shared
five-second attempt deadline and a ten-connection limit. A disconnect, deletion
or endpoint or password edit cancels the task. Health probes detect drops.
Connections close after 300 seconds of inactivity by default. Setting the
timeout to zero disables idle closing. Tests use temporary clients with the same capacity limit and protocol
handshakes. The current Memcached driver requires an IPv4 endpoint. Redis and Valkey identify themselves through HELLO
and INFO when allowed. CacheG can connect when an ACL denies metadata commands,
with version or mode shown as unavailable when it cannot confirm them.

## Keys workspace

Connecting a profile opens its Keys tab. Each profile has one tab, which uses
the normal workspace layout and tab retention. Searches, selected keys and
metadata live in memory. A restored tab prompts for a connection.

The supervisor owns one cancellable listing per connected profile. Each listing
owns a dedicated transport and returns pages on demand. Stop, tab close, a
replacement search and disconnect drop that transport. The renderer also checks
that a reply belongs to the current search before displaying it. Redis, Valkey
and Hazelcast metadata reads reuse one profile-scoped transport. A dropped read reports the error and the following read opens a new
transport. Redis and Valkey select the tab's active database on that transport
before issuing metadata commands. Disconnect closes both transports.

- Redis and Valkey use SCAN with MATCH and TYPE. The database number applies to
  the tab's requests. The tree groups byte names at literal colons and combines
  single-child paths. The viewport requests TYPE and PTTL for visible keys.
  Selection also requests a sampled MEMORY USAGE estimate where available.
  SCAN covers the connected Redis or Valkey endpoint. In cluster mode this is
  the connected node.
- Memcached reads `lru_crawler metadump all` line by line and applies a
  case-sensitive name substring filter locally. The dump is a snapshot that can
  miss keys during activity. Rows append in arrival order during the dump and
  between loads. When the snapshot ends or reaches the cap, the tab groups
  the loaded names at literal colons and shows the key count for each group.
  A dedicated socket keeps other commands available. The tab can open a typed
  text or Base64 name if the crawler is unavailable or busy. Opening
  uses metadata-only metaget, with snapshot metadata as a fallback when
  available. The running server's meta protocol may reject very long binary
  names even when the dump can represent them.
- Hazelcast lists distributed maps, then walks the selected map's partitions
  through the existing gateway and cursor. The bytes of a serialized key,
  including the HeapData header, are preserved. Entry-view metadata supplies
  TTL and serialized size when the server provides an entry view. Hazelcast
  keys stay in a flat list.

Each load publishes keys progressively until about 2,000 new names are shown,
the listing finishes, the cap is reached or the user presses Stop. The tab
distinguishes an active search, a pause with more available and a complete
listing. The renderer virtualizes rows, merges newly sorted Redis and Valkey
batches into the existing order, and represents contiguous leaves as ranges.
Groups show how many loaded keys they contain. A listing stops at 100,000
unique keys or 16 MiB of raw names. Plain names display directly. Ambiguous
names use a quoted form that distinguishes literal escapes from control bytes.
The selected key's Base64 field exposes its exact name, including invalid UTF-8.
The Keys IPC has read-only operations. The renderer displays metadata and never
receives entry values.

The viewport and key details use the same TTL formatting. Remaining time
shows up to two nonzero units from days, hours, minutes and seconds. A
positive fractional second rounds up. Zero and expired TTLs read `0 s`.
