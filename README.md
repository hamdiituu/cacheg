<div align="center">

<img src="assets/icons/cacheg-icon.png" alt="CacheG app icon" width="112" height="112">

# CacheG: open-source Redis GUI

**A free desktop client for Redis, Valkey, Memcached and Hazelcast.**<br>
Browse keys, edit values and run commands on macOS, Windows and Linux.

[![Quality](https://github.com/hamdiituu/cacheg/actions/workflows/quality.yml/badge.svg?branch=main)](https://github.com/hamdiituu/cacheg/actions/workflows/quality.yml)
[![Latest release](https://img.shields.io/github/v/release/hamdiituu/cacheg)](https://github.com/hamdiituu/cacheg/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Platforms: macOS, Windows, Linux](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-blue)
![Status: early development](https://img.shields.io/badge/status-early%20development-orange)

[Download](#download) · [Features](#features) · [Supported servers](#supported-servers) · [Build from source](#build-from-source) · [FAQ](#faq) · [Contributing](#contributing)

<img src="docs/images/value-json-dark.jpg" alt="CacheG showing a JSON value from Redis, with Redis, Memcached and Hazelcast connections in the sidebar" width="860">

</div>

CacheG is a desktop GUI that keeps all your cache servers in one window. It is
built with Tauri, Rust and React, and is released under the MIT license.

## Download

Get CacheG for macOS, Windows or Linux from the
**[latest release](https://github.com/hamdiituu/cacheg/releases/latest)**.

| System | File |
|---|---|
| macOS 12 or later, Apple silicon | `macOS-arm64.dmg` |
| macOS 12 or later, Intel | `macOS-x64.dmg` |
| Windows, 64-bit | `win-x64.exe` |
| Linux, 64-bit | `x86_64.rpm` |

The packages are not signed yet, so your system warns before the first start:

- **macOS:** Try to open CacheG once. Then go to **System Settings > Privacy &
  Security** and choose **Open Anyway**.
- **Windows:** If SmartScreen appears, choose **More info > Run anyway**.

See the [code signing policy](#code-signing-policy) for plans to sign the Windows
packages.

Then choose **Connections**, add a server such as `localhost` with port `6379`,
and connect.

## Features

### Browse keys in a tree or table

- Group key names at colons, or sort and filter them in a table.
- Search by name or Redis pattern, and filter by type, remaining time and size.
- Show fields of JSON values as table columns.
- Redis and Valkey keys load in pages with `SCAN`, not with the blocking `KEYS`
  command.

<img src="docs/images/keys-json-columns-dark.jpg" alt="Redis keys in a table with type, remaining time, size and JSON field columns" width="860">

### View and edit values

- View values as a table, text, colored JSON or hex.
- Edit Redis and Valkey strings, hashes, lists, sets, sorted sets and JSON
  documents, and add entries to streams.
- Create and delete keys, and change or remove their expiry (TTL).
- If a value changed on the server since you opened it, CacheG shows the conflict
  instead of overwriting it.

### Run commands in the console

- Use a console for Redis, Valkey and Memcached with command suggestions.
- Quote arguments as you would in `redis-cli`.
- Choose which commands ask for confirmation. `DEL`, `FLUSHALL` and other risky
  commands ask by default.

<img src="docs/images/console-dark.jpg" alt="CacheG command console with Redis replies and command suggestions" width="860">

### Work safely with several servers

- Mark a connection as read-only to refuse writes from CacheG.
- Connect to Redis and Valkey over TLS, with your own CA certificate if needed.
- Passwords are encrypted, with the key kept in the system credential store.
- See version, uptime, memory and hit rate in the server summary.
- Open tabs side by side, keep notes, and switch between light and dark themes.

## Supported servers

| | Browse keys | Edit values | Console | Server summary |
|---|:---:|:---:|:---:|:---:|
| **Redis** | Yes | Yes | Yes | Yes |
| **Valkey** | Yes | Yes | Yes | Yes |
| **Memcached** | Yes | Yes | Yes | Yes |
| **Hazelcast** | Yes | Yes | No | Yes |

- Editing in Redis needs version 6.2 or later.
- In a Redis or Valkey cluster, CacheG shows the keys of the node you connect to.
- Memcached connections need an IPv4 address, and its key list can be incomplete.
- Hazelcast connections use plain TCP. The client is written for Hazelcast 5.5;
  see [Hazelcast support](docs/hazelcast.md).

## Build from source

You need Node.js 22.13 or later, [Rust](https://rustup.rs) and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/hamdiituu/cacheg.git
cd cacheg
npm ci
npm start
```

Create an installer for your system with `npm run tauri build`. See
[Packaging](docs/packaging.md) and [Testing](docs/testing.md) for details.

## FAQ

### Is CacheG free?

Yes. CacheG is free and open source under the MIT license.

### Is CacheG an alternative to Redis Insight?

It can be, if you need to browse keys, edit values and run commands. CacheG also
connects to Valkey, Memcached and Hazelcast from the same window.

### Does CacheG work with Valkey?

Yes. Valkey has the same key browser, editors and console as Redis.

### Does CacheG send data anywhere?

CacheG connects to the servers you add. The default build has no update address,
so it does not check for updates.

## Code signing policy

The Windows packages are not signed yet. CacheG is applying to the SignPath
Foundation program for open-source projects. Once it is accepted, this applies:

Free code signing provided by [SignPath.io](https://signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

- **Authors, reviewers and approvers:** [Hamdi Tuğ](https://github.com/hamdiituu)
- **Builds:** GitHub Actions builds every release from the source code in this
  repository. An approver confirms each signing request.
- **Privacy:** This program will not transfer any information to other networked
  systems unless specifically requested by the user or the person installing or
  operating it.

## Documentation

- [Architecture and limits](docs/architecture.md)
- [Hazelcast support](docs/hazelcast.md)
- [Security model](docs/security-model.md)
- [Local storage](docs/storage.md)

## Contributing

Bug reports, ideas and pull requests are welcome. Read
[CONTRIBUTING.md](CONTRIBUTING.md) before you start, and
[open an issue](https://github.com/hamdiituu/cacheg/issues) to report a problem.
Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Hamdi Tuğ

CacheG is an independent project. It is not affiliated with Redis, Valkey,
Memcached or Hazelcast, whose names belong to their owners.
