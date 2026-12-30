# Security model

The desktop shell accepts commands from the CacheG window on the bundled origin
or the dedicated development origin. Request schemas validate known fields.
The webview CSP restricts scripts and connections to local application resources
and Tauri IPC. Notes remain plain text.

Profile reads return a password-presence flag. The explicit password write
request is the only credential input. Rust encrypts the password with AES-256-GCM
and stores the vault key in the OS credential store as
`com.cacheg.desktop.vault` / `cacheg-vault-key`. A vault write fails if the key
cannot be loaded or stored. Tests substitute temporary or in-memory key stores.

Redaction masks known credentials in errors and audit detail. The app rejects
saved notes with detected credentials and omits that text from workspace autosave.
