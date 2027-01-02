# Release builds

1. Set the same version in `package.json`, `package-lock.json`,
   `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` and the bundled release notes.
2. Merge the change, then push a matching tag, such as `v0.1.0`.
3. The **Release** workflow runs the quality checks, builds the macOS, Windows
   and Linux packages and adds them to a draft GitHub release with
   `SHA256SUMS.txt`. Check the draft, then publish it.

## macOS signing

Without signing secrets the packages are named `UNSIGNED`, and macOS warns
before opening the app. To sign and notarize them, add these repository secrets:

| Secret | Value |
| --- | --- |
| `MACOS_CERTIFICATE_P12_BASE64` | Developer ID Application certificate, Base64 |
| `MACOS_CERTIFICATE_PASSWORD` | Password of the certificate |
| `MACOS_SIGN_IDENTITY` | `Developer ID Application: Name (TEAMID)` |
| `APPLE_API_KEY_P8_BASE64` | App Store Connect API key, Base64 |
| `APPLE_API_KEY_ID` | Key ID |
| `APPLE_API_ISSUER_ID` | Issuer ID |

A signed release also contains the update feed manifests. The Windows installer
is always unsigned. The default build has no feed address.

## By hand

Collect the DMG, ZIP, NSIS and RPM artifacts with `npm run collect:release`.
Use `npm run verify:release` and `npm run generate:update-manifests` to generate
checksums and feed manifests from those exact artifacts.
