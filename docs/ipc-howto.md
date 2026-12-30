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

`cacheg:keys:start` registers a search on a connected profile. Use its profile ID
and request ID for `cacheg:keys:next` and `cacheg:keys:stop`.
`cacheg:keys:maps` lists Hazelcast maps and `cacheg:keys:inspect` reads metadata
for names sent as Base64. Redis and Valkey requests carry the selected database.
Hazelcast requests carry the complete map name and serialized key. Results
preserve the byte sequence and contain metadata without key values.

Redis and Valkey metadata inspection accepts a batch of visible key names with
`includeSize` enabled. This returns sampled memory estimates where available.
The Keys tab's `keyView` preference is an optional field in workspace state.
