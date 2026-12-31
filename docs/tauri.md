# Tauri and Rust

`src/tauri/main.tsx` starts React and exposes the typed `window.cacheg` API.
`src-tauri/src/shell.rs` owns the window, native menu and confirmation dialogs.
The shell saves window bounds and maximize state. On close it asks the interface
to flush workspace and settings changes, with a timeout if the page stops
responding. The shell signals all connection tasks and pending tests to close
when the window closes, including during a restart.

The bundle identifier is `com.cacheg.desktop`. Development uses
`http://localhost:5217` with a strict port. The packaged webview uses Tauri's
bundled asset origin. User data, vault keys and update cache names belong to
CacheG. The shell has no shared single-instance lock.

Run `npm run tauri dev` for development. See [packaging](packaging.md) and
[testing](testing.md) for the build and test commands.


The shell applies the stored appearance when it creates the window and
updates the native window appearance after a successful settings save. System
clears the native override so the title bar follows OS appearance changes.
