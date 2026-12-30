# Architecture

- `src/renderer` holds React views and Zustand stores. The editor uses
  Monaco's plain-text mode. The sidebar lists profiles and saved notes.
- `src/shared` defines the domain, request schemas and desktop API.
  `src/tauri/main.tsx` connects the API to Tauri.
- `src-tauri/src` contains the desktop shell, IPC handlers, SQLite repositories,
  profile service, vault, activity logger and updater.

The main workspace keeps tab order and pinning per split. SQLite stores the
layout, note drafts and settings. A saved note has its own identity, folder,
tags and optional profile assignment.
