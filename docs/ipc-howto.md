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
After subscribing, the renderer calls `cacheg:conn:states` for the current
connecting and connected profiles. Profile reads and status messages
contain no passwords.

`cacheg:workspace:remember` stores the live tab layout and exact Base64 key
identities in Rust memory. `cacheg:workspace:recover` releases old page
sessions and returns that layout. The separate disk workspace channels
continue to carry only durable tabs and note drafts.

`cacheg:keys:start` registers a search on a connected profile. Use its profile ID
and request ID for `cacheg:keys:next` and `cacheg:keys:stop`.
`cacheg:keys:maps` lists Hazelcast maps and `cacheg:keys:inspect` reads metadata
for names sent as Base64. Redis and Valkey requests carry the selected database.
Hazelcast requests carry the complete map name and serialized key. Results
preserve the byte sequence and contain metadata without key values.

`cacheg:keys:databases` accepts a connected profile ID and returns the
Redis or Valkey database numbers and key counts reported by `INFO keyspace`.
An empty array means the snapshot reports zero populated databases. Null
means database discovery is unavailable, for example under a restricted ACL.
The result contains no raw server reply or key names.

Redis and Valkey metadata inspection accepts a batch of visible key names with
`includeSize` enabled. This returns sampled memory estimates where available.
The Keys tab's `keyView` and `valueView` preferences are optional fields in
workspace state. The settings payload carries the defaults for new tabs
under `views`.

`cacheg:keys:preview` reads a batch of up to 32 Base64 names in one scope and
returns one bounded value or status per name in request order. The renderer
passes only loaded names and ignores cancelled or invalidated results. Column
choices and discovered field labels never enter workspace IPC.

`cacheg:keys:value-start` registers a separate read session scoped to one
profile, database or map, and Base64 key name. `cacheg:keys:value-next` requests
one page in that session and `cacheg:keys:value-stop` drops it. An open or reload
can supply the previous type and choose a deliberate full read. Pages carry a
single byte payload or collection rows, metadata, and a read or limit status.
Each session ID is unique to one open. The renderer discards replies after
replacement or cancellation.


`cacheg:keys:write` uses the read session ID for changes to an existing key.
The session binds the operation to the key and holds the server guard. A
collection item target is its original loaded row number, independent of any
renderer filter or sort. Creation supplies its own scope and exact name.
Hazelcast creation accepts a UTF-8 key name and returns the serialized key
bytes in Base64, as other successful writes return their key identity.
Validation covers action fields and value format. A conflict or an unconfirmed
write requires a fresh read before the next mutation.
