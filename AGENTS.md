# AGENTS.md — CacheG

CacheG 0.1.0 is a Tauri desktop workspace for a future Redis and Valkey client.
Keep the workspace, profile manager and local features usable on their own.

- Rust owns SQLite, the secret vault and updater. The renderer uses the typed
  `window.cacheg` API and renders user content as text.
- Validate every IPC payload against the generated schemas and restrict calls
  to the app window. See [IPC](docs/ipc-howto.md).
- Keep CacheG data isolated under `CacheG/cacheg.db` and credential service
  `com.cacheg.desktop.vault`, account `cacheg-vault-key`. No legacy data import.
- Send new profile passwords only on the explicit write request. Keep them out
  of state, profiles, audit records, errors and logs. Encrypt them before SQLite.
- Tests use temporary databases and fake key stores. Run Cargo checks serially.
- The update feed defaults to absent. Only an explicit feed can enable requests
  or update actions. Test updates with a local server.

See [architecture](docs/architecture.md), [storage](docs/storage.md),
[security](docs/security-model.md) and [testing](docs/testing.md).
