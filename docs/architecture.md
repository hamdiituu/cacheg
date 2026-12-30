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
