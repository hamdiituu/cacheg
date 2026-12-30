# Release builds

Set the same version in `package.json`, `src-tauri/Cargo.toml` and the
bundled release notes before packaging. Build installers with Tauri.
For a macOS update, archive the packaged app as a ZIP with its bundle metadata,
and sign the app so the running build can verify the replacement.

If publishing an update feed, collect the DMG, ZIP, NSIS and RPM artifacts with
`npm run collect:release`. Use `npm run verify:release` and
`npm run generate:update-manifests` to generate checksums and feed manifests
from those exact artifacts. The default 0.1.0 build has no feed address.
