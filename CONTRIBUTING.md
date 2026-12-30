# Contributing to CacheG

Run `npm ci` and `npm start` from the repository root. See the
[Tauri notes](docs/tauri.md) for the app layout and [testing](docs/testing.md)
for the verification commands.

Keep changes within the affected layer. When changing a desktop request, update
the TypeScript API, schema and Rust handler together. Include the regenerated
schema with the change. Use test databases and fake credential stores.

Report bugs with the release or commit, OS, and steps needed to reproduce them.
Redact passwords and connection credentials from logs and screenshots. Send
security reports through the private process in [SECURITY.md](SECURITY.md).
