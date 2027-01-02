# Scripts

- `npm run build:ipc` regenerates the Rust request schemas from Zod.
- `npm run build:icons` regenerates the desktop icons from the SVG.
- `npm run collect:release` copies Tauri bundles into the release directory.
- `npm run verify:release` verifies the artifact set and writes SHA-256 sums.
- `npm run generate:update-manifests` writes the updater's YAML manifests.
- `node scripts/smoke-tauri.mjs --executable <path>` checks that a built app starts.
