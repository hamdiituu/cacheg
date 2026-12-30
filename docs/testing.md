# Testing

Run these from the repository root. Run Cargo commands serially.

```sh
npm run typecheck
npm run lint
npm test
(cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)
```

The E2E suite runs the bundled frontend in Chromium against the Rust
`desktop-ipc` example. It covers Welcome, tabs and splits, settings, themes,
profiles and groups, saved notes, activity and updates.

```sh
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/playwright"
npx playwright install chromium
npm run build:frontend
(cd src-tauri && cargo build --example desktop-ipc)
npm run test:e2e
```

Each test owns a temporary data directory and a file-based test key. Relaunch
reuses that directory only within the test. Update tests use loopback servers.
Chromium tests cover the renderer and Rust handlers. Verify native window
events, system dialogs, the OS vault and platform packaging separately.

To use an installed Chromium browser, run `CACHEG_E2E_CHANNEL=chrome npm run test:e2e`.
Without this setting, Playwright uses its bundled Chromium.
