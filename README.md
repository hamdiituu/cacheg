# CacheG

CacheG 0.1.0 is the desktop foundation for a Redis and Valkey client. This release
manages local connection profiles, plain-text notes, folders, settings and
activity. It does not open server connections.

The workspace supports pinned tabs, horizontal splits, light/dark/system themes,
and a command palette. Tabs can show Welcome, Connections, Settings, Activity Log,
Release Notes, or notes. Saved notes are available in the Explorer sidebar.

## Develop

Use Node 22.13 or later, the Rust toolchain in `src-tauri/rust-toolchain.toml`,
and the system prerequisites for Tauri 2.

```sh
npm ci
npm start
```

See [Testing](docs/testing.md) for checks and [Packaging](docs/packaging.md) for
desktop bundles. CacheG uses its own local data and credential store. The update
feed is unconfigured by default.

Hamdis Project develops CacheG under the MIT license.
