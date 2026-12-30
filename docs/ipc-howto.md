# Desktop IPC

Define a strict Zod schema under the `cacheg:` prefix in
`src/shared/ipc/index.ts`. Add the typed method to `desktop-api.ts` and its
Tauri adapter in `src/tauri/main.tsx`. Add a Rust handler under
`src-tauri/src/ipc` and declare any renderer event explicitly.

Run `npm run build:ipc` to regenerate `src-tauri/schema/ipc.json`. The Rust
validator checks the generated rules before dispatch and returns a redacted
error envelope. The schema test detects unhandled keywords and TypeScript
tests check that the generated file matches its source.

The connection handlers validate the options for the selected server type.
`cacheg:conn:test` accepts an unsaved draft and a request ID that
`cacheg:conn:cancel-test` can cancel. `cacheg:conn:connect` and
`cacheg:conn:disconnect` address saved profiles by ID. The
`cacheg:event:connection-state` event carries public status and server metadata.
Profile reads and status messages contain no passwords.
