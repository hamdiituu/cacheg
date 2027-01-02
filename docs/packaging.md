# Packaging

Tauri builds macOS `app` and `dmg` bundles, Windows `nsis`, and Linux `rpm`.
Build on the respective platform with its system prerequisites. The package
name is CacheG and the bundle identifier is `com.cacheg.desktop`.

```sh
npm run build:icons
npm run tauri build -- --bundles app
```

`npm run build:icons` renders `assets/cacheg-icon.svg` into the desktop PNG,
ICNS and ICO using the Tauri CLI. Desktop bundles are under
`src-tauri/target/release/bundle` for a native build.

The **Packages** workflow builds and starts every package when packaging files
change. Run it by hand from the Actions tab to download test installers. See
[Release builds](RELEASE.md) for publishing.

## Updates

The default build has no feed. An explicit `CACHEG_UPDATE_FEED_URL` at build
time or launch enables the updater on macOS, Windows or Linux RPM installs.
The updater offers a consent prompt, verifies downloaded package checksums,
and on macOS checks the replacement app against the running app's signing
requirement. Windows provides the installer link from the configured feed.

The request header `X-CacheG-Device-Id` carries a persisted random ID when
updates are enabled. Downloads use the `cacheg-updater/pending` cache folder.
