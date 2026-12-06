# Kiri (雾径)

[简体中文](README.md) | English

**Kiri** is a local Windows desktop proxy gateway and transparent TUN split-routing console built with Electron, TypeScript, React 19, and bundled `sing-box`. It runs standalone with zero external Python or .NET runtime dependencies.

## Features

- **Dual independent intake switches (TUN + System Proxy)**:
  - **TUN Mode**: Transparent system-wide IP takeover (`tun`) for browsers, terminals, AI CLIs, and games (zero-UAC once Background Service Mode is installed).
  - **System Proxy**: Standard-privilege browser proxy (`127.0.0.1:8799`) that works even with TUN turned off (allowing non-elevated proxy-only startup and coexistence with other TUN apps); stopping the service only clears Kiri-owned system proxy entries.
- **Four-mode instant hot-switching**: Switch between **Rule** (`DirectDomains` direct, `ForeignDomains` foreign nodes, rest via `DomesticUpstream`), **Direct**, **Domestic**, and **Foreign** with synchronized DNS rules while keeping private/LAN traffic always direct.
- **Private & LAN traffic always direct**: `ip_is_private`, `lan`, `local`, and `arpa` always bypass proxies.
- **Single-port local proxy**: `127.0.0.1:8799` handles HTTP, HTTPS `CONNECT`, SOCKS5 forwarding, and `/__health` / `/__status` queries.
- **Separated lightweight supervision**: Reuses `Kiri.exe`'s embedded Node runtime (`ELECTRON_RUN_AS_NODE=1` / `--supervisor`) for the background supervisor and local `8799` gateway worker, preserving gateway-only restarts (without interrupting TUN) alongside full service restarts.
- **Bundled sing-box**: Packs `bin/sing-box.exe` inside the release output (both unpacked directory and portable single-file `Kiri.exe`).

Kiri is strictly for local use and does not expose a public proxy or public API.

## Layout

```text
src/
  main/        Electron main process & preload (IPC, tray, UAC elevation, --snapshot/--supervisor)
  core/        Gateway server, supervisor, subscription parser, endpoint probes, selector & config generator
  renderer/    React 19 4-tab console UI (Overview, Nodes, Subscription, Rules)
  shared/      Shared types, domain validation, and log sanitization
tools/         Icon generator (build-icon.mjs) and sing-box core installer (install-core.mjs)
assets/        Generated app icons (kiri.png / kiri.ico)
bin/           sing-box binary and SHA-256 source metadata (source.json)
config/        Public defaults (settings.json), local overrides (settings.local.json), and generated config.json
tests/         Vitest unit tests
docs/          Architecture, packet flow, console, maintenance, and verification docs
state/         Subscription output, node credentials, endpoint history, and runtime state (ignored)
logs/          Service, gateway, and sing-box logs (ignored)
work/          Release builds (work/release/), rollback backups, and temporary scratch files (ignored)
```

For daily configuration, edit `config/settings.local.json` (or use the console UI). See [`config/README.md`](config/README.md).

## Development & Packaging

### Requirements

- Windows 10/11 x64
- Node.js 20+ (build/development only; packaged `Kiri.exe` runs standalone)
- Administrator privileges when starting TUN or registering autostart

### Commands

```powershell
# Install dependencies and download/verify sing-box core
npm install
npm run install:core

# Build icons, main/core TypeScript, and React renderer
npm run build

# Run the Vitest unit test suite
npm test

# Launch the console in development mode
npm start

# Package unpacked directory build (work/release/win-unpacked/Kiri.exe)
npm run pack:dir

# Package portable single-file executable (work/release/Kiri.exe)
npm run pack:exe
```

## Desktop Console

1. **Overview**: Service/port status, conflicting TUN detection, start/stop/restart/gateway-only restart, **4-mode hot switcher** (`Rule` / `Direct` / `Domestic` / `Foreign`), independent **TUN Mode** and **System Proxy** toggles, Background Service Mode (`KiriHelper`), and logon autostart (`KiriService`).
2. **Nodes**: Region & search filtering, read-only latency probes via the sing-box controller (`/proxies/{tag}/delay`), one-click manual node pinning, and auto-selection (`regions` / `all`, with optional immediate scan).
3. **Subscription**: Displays subscription name (`Content-Disposition`, defaulting to "主订阅"), node count, update time, and traffic usage (`Subscription-Userinfo`), plus forced refresh and URL import without ever displaying or logging the subscription URL.
4. **Rules**: Edits `DirectDomains` and `ForeignDomains` with "Save only" and "Save and apply" (full service restart including TUN).

### Elevation, Service Mode & CLI Flags

- Launches with standard privileges (`asInvoker`). Proxy mode switching, node selection, latency probes, subscription import/refresh, saving rules, and gateway-only restarts work without elevation.
- **Background Service Mode (Recommended)**: Click "Install Background Service" once to authorize and register the resident `KiriHelper` scheduled task (communicating over an authenticated local Windows Named Pipe). Afterwards, launching `Kiri.exe` normally unlocks starting/stopping TUN, full restarts, autostart toggling, and "Save and apply" with zero UAC prompts. You can also uninstall the service anytime from the Overview page, or use one-off "Restart as Administrator".
- CLI flags:
  - `--root <dir>`: Use an isolated data directory (for shadow verification).
  - `--snapshot <file>`: Write a read-only status JSON snapshot headlessly and exit without mutating anything.
  - `--instance <name>`: Use an isolated `userData` path alongside the regular instance.
  - `--helper`: Run headless privileged IPC helper mode (used by the `KiriHelper` task).
  - `--supervisor`: Run headless supervisor mode (used by portable builds for background execution and autostart).

## Notes

- Disable the Windows system proxy and any competing VPN/proxy TUN adapters before starting Kiri. If a conflicting TUN (such as `Meta` or `tun0`) is detected, Kiri enters `blocked` safely instead of interfering with host networking.
- Never commit or publish `config/settings.local.json`, `state/`, `logs/`, subscription URLs, tokens, or controller secrets.

## More Documentation

- [Architecture and components (Chinese)](docs/ARCHITECTURE.md)
- [Ordinary application packet flow (Chinese)](docs/PACKET-FLOW.md)
- [Desktop console (Chinese)](docs/GUI.md)
- [Maintenance, diagnostics, and recovery (Chinese)](docs/MAINTENANCE.md)
- [Verification scope (Chinese)](docs/VERIFICATION.md)

## License

[GPL-3.0-or-later](LICENSE)

### Third-party notices

- **sing-box**: GPL-3.0-or-later. Not committed to Git; downloaded and SHA-256 verified via `tools/install-core.mjs` from `bin/source.json` and bundled via `extraResources`.
- **SakuraCat**: Not bundled. Kiri only imports user-provided Trojan subscriptions and does not depend on the SakuraCat app at runtime.
