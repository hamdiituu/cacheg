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
that a reply belongs to the current search before displaying it. Metadata
requests use a separate transport and share the profile's disconnect signal.

- Redis and Valkey use SCAN with MATCH and TYPE. The database number applies to
  the tab's requests. The tree groups byte names at literal colons and combines
  single-child paths. The viewport requests TYPE and PTTL for visible keys.
  Selection also requests a sampled MEMORY USAGE estimate where available.
  SCAN covers the connected Redis or Valkey endpoint. In cluster mode this is
  the connected node.
- Memcached reads `lru_crawler metadump all` line by line and applies a
  case-sensitive name substring filter locally. The dump is a snapshot that can
  miss keys during activity. A dedicated socket keeps other commands available.
  The tab can open a typed text or Base64 name if the crawler is unavailable or busy. Opening
  uses metadata-only metaget, with snapshot metadata as a fallback when
  available. The running server's meta protocol may reject very long binary
  names even when the dump can represent them.
- Hazelcast lists distributed maps, then walks the selected map's partitions
  through the existing gateway and cursor. The bytes of a serialized key,
  including the HeapData header, are preserved. Entry-view metadata supplies
  TTL and serialized size when the server provides an entry view.

The renderer virtualizes the loaded rows. A search stops at 20,000 unique keys
or 4 MiB of raw key names, whichever comes first, and the tab displays the
limit. Escaped names distinguish literal escape sequences from control bytes.
The selected key's Base64 field exposes its exact name, including invalid UTF-8.
The Keys IPC has read-only operations. The renderer displays metadata and never
receives entry values.
