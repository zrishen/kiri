# Kiri

[简体中文](README.md) | English

A local Windows proxy gateway and split-routing console. Manage subscriptions, a domestic relay, TUN, and system proxy from one window, with one-click switching between Rule, Direct, Domestic, and Foreign modes.

[![Latest Release](https://img.shields.io/github/v/release/zrishen/kiri?label=release)](https://github.com/zrishen/kiri/releases/latest)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-2b6a7d)
[![License](https://img.shields.io/badge/license-GPL--3.0--orlater-6b7c93)](LICENSE)

![Kiri console overview](docs/images/overview.png)

## Download

Get the latest build from [Releases](https://github.com/zrishen/kiri/releases/latest):

- `Kiri-Setup-<version>.exe`: installer with in-app auto-update (recommended)
- `Kiri-Portable-<version>.exe`: portable single-file executable; replace the file to upgrade

Windows 10 / 11 x64.

## Why Kiri

- **Three-way split routing**: direct domains go direct, foreign domains use subscription nodes, and everything else goes through your domestic relay; private and LAN addresses always stay direct.
- **Independent TUN and system proxy**: TUN transparently covers the whole machine; system proxy works with standard privileges for browsers and other proxy-aware apps without overwriting other proxy tools. Existing TUN adapters are detected and avoided safely.
- **Automatic node selection**: filter by region, search, and run read-only latency tests. Pin a node manually or let Kiri select the best one automatically, with background health checks, failover, and rollback observation.
- **Standalone virtual LAN**: dedicated sidebar page with online peers and latency, supporting direct EasyTier (with optional P2P hole-punching and automatic relay fallback) or VLESS relay over your domestic line.
- **Authorize once, run quietly**: grant elevation once through the background service, then toggle TUN, apply rules, and manage autostart without repeated UAC prompts. Closing the window keeps the gateway running in the tray; logon autostart stays silent.
- **Local-first**: subscriptions, nodes, and rules stay on your machine. Subscription URLs are never shown in the UI or written to logs. No account or cloud service required.

## Four Modes

| Mode | Traffic |
|---|---|
| Rule | Split by direct / domestic / foreign domain lists |
| Direct | Everything connects directly |
| Domestic | Everything uses the domestic line |
| Foreign | Everything uses subscription nodes |

In Rule mode, unmatched traffic can fall back to direct, domestic, foreign, or IP-based routing.

## Quick Start

1. Download and launch the installer (or run the portable executable).
2. Open **网络代理 → 线路配置 (Network Proxy → Routes)** to import a foreign subscription and optionally configure a domestic proxy.
3. Open **网络代理 → 节点 (Network Proxy → Nodes)** to pin a node or enable automatic selection, and toggle System Proxy or TUN from the top bar.
4. Open **虚拟局域网 (Virtual LAN)** to configure Direct (with optional P2P) or VLESS Relay; quick toggles and proxy mode switching are also available in the system tray menu.

> Turn off the Windows system proxy and any other proxy TUN before enabling TUN. Kiri does not provide public nodes or subscriptions; use your own subscription and domestic VPS.

## Documentation

- [Desktop console (Chinese)](docs/GUI.md)
- [Maintenance and recovery (Chinese)](docs/MAINTENANCE.md)
- [Architecture and components (Chinese)](docs/ARCHITECTURE.md)
- [Packet flow (Chinese)](docs/PACKET-FLOW.md)
- [Verification scope (Chinese)](docs/VERIFICATION.md)

## License

[GPL-3.0-or-later](LICENSE)

Bundled `sing-box` is licensed under GPL-3.0-or-later. SakuraCat is not distributed with Kiri; Kiri only imports user-provided Trojan subscriptions.
