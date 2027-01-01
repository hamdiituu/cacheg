# Security model

The desktop shell accepts commands from the CacheG window on the bundled origin
or the dedicated development origin. Request schemas validate known fields.
The webview CSP restricts scripts and connections to local application resources
and Tauri IPC. Notes remain plain text.

Profile reads return a password-presence flag. Explicit save and test requests
can carry a typed password. A test uses the typed password for that attempt or
loads the saved password if the draft keeps it. Rust encrypts saved passwords
with AES-256-GCM
and stores the vault key in the OS credential store as
`com.cacheg.desktop.vault` / `cacheg-vault-key`. A vault write fails if the key
cannot be loaded or stored. Tests substitute temporary or in-memory key stores.

Rust returns fixed, categorized connection errors in place of raw driver
errors. Connection logs and events contain operation results and public status
metadata. Redis and Valkey TLS uses rustls with bundled WebPKI trust roots. A
supplied PEM CA replaces those roots. The unsafe TLS choice disables certificate verification. Plain
connections do not encrypt traffic. The backend's `connections::writable`
gate checks the current saved profile before dispatching any key write.

Redaction masks known credentials in other errors and audit detail. The app rejects
saved notes with detected credentials and omits that text from workspace autosave.

The Keys tab uses the same window-restricted, schema-validated IPC. Requests
address live profiles and use their saved credentials inside Rust. Listing,
metadata and value reads work on read-only profiles. Names, values and metadata
remain in memory and are presented as text. Exact bytes cross IPC as Base64.
Values are excluded from persistence, activity records, application logs and
error messages. Preview field labels and the per-tab column choices derived
from them stay in renderer memory for the tab's lifetime. They never enter
saved workspace state. Preview requests carry only scope and key names.
Database discovery exposes only counts and database numbers from Redis or
Valkey's read-only INFO keyspace response. Server errors are mapped to fixed
messages.

Redis-family value connections request `CLIENT NO-TOUCH ON`. When the server
version or ACL refuses it, reads can update LRU or LFU access metadata. They can
also affect hit/miss counters and trigger ordinary expiry checks. Memcached
uses the metaget `u` flag on both size and value requests to suppress LRU
updates. Its request counters still reflect those reads. Hazelcast uses the
entry-view operation, which looks up the record without recording a normal get
or refreshing idle time in the tested member implementation. Hazelcast may
serialize the entry on the member to create the reply.


Write requests use the same window and schema validation. Existing-key writes
use the binding between the active value-read token and that key, database or
map. Redis and Valkey use the watched connection for the transaction.
Memcached checks CAS and Hazelcast checks the entry revision under a lock and
uses conditional map calls. See [the write and expiry behavior](architecture.md#key-writes-and-expiry)
for server-specific limits.

The activity log records the action, profile and outcome. Raw server errors and
payloads stay out of the renderer's error messages, activity records and logs.
The renderer does not persist key drafts. A lost reply is reported separately
from a conflict or a confirmed refusal. The next read shows the current server
state.


## Renderer recovery and clipboard

Recovery data is held by the current Rust process and delivered through the
validated app-window IPC. It contains tab layout and exact key identities.
Value data and key edit drafts are excluded. A fresh process starts with an
empty recovery snapshot. Render failures log the affected area and a safe
error class only. For copy actions, exact content is written directly to the
system clipboard and the interface announces the result without including
the content.
