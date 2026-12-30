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
gate checks the current saved read-only flag before a remote write can be added
to the IPC surface.

Redaction masks known credentials in other errors and audit detail. The app rejects
saved notes with detected credentials and omits that text from workspace autosave.

The Keys tab uses the same window-restricted, schema-validated IPC. Requests
address live profiles and use their saved credentials inside Rust. The listing
and metadata commands work on read-only profiles. Key names and metadata remain
in memory, and errors use fixed messages instead of server replies. The
renderer treats key names as text and encodes byte identity as Base64 across IPC.
