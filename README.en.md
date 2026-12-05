# local-gateway

[简体中文](README.md) | English

local-gateway is a local network gateway for Windows. It simplifies everyday networking and proxy routing from one place.

## What it is for

- A gateway TUN named `tun` owns system IP traffic, so every application follows the same routing rules.
- Domains in `DirectDomains` go directly through the physical interface.
- Domains in `ForeignDomains` use the Sakura foreign nodes.
- Everything else falls back to `DomesticUpstream` (the domestic VPS).
- Select a working route automatically and switch when a node becomes unhealthy.
- Private and LAN addresses always go direct.
- Port 8799 is a local HTTP/SOCKS proxy only; it does not expose an AI API.

The project runs only on your local machine. It does not provide a public proxy or public API.

## Layout

```text
config/      public defaults, local persistent config, and generated sing-box config (see config/README.md)
scripts/     all PowerShell, CMD, and BAT files
gateway/     Python gateway and routing logic
gui/         WPF desktop console source
bin/         sing-box binary and source metadata
docs/        architecture, packet flow, maintenance, and verification
tests/       unit tests
tools/       local maintenance tools
state/       subscription, node credentials, and runtime state
logs/        service and sing-box logs
work/        local work and rollback material, not committed
```

The module map for `gateway/` is in [`gateway/README.md`](gateway/README.md). In day-to-day use, edit only `config/settings.local.json`; `config/settings.json` holds public defaults and `config/config.json` is generated. See [`config/README.md`](config/README.md).

Everyday entry points live under `scripts/`, for example `.\scripts\Start.bat`, `.\scripts\Status.bat`, and `.\scripts\Stop.bat`.

## Before you start

- Windows 10/11 x64.
- PowerShell 5.1 or PowerShell 7.
- Python 3.14.
- Administrator privileges.
- A compatible Trojan subscription URL. The SakuraCat application is not a runtime dependency.

## Getting started

Open PowerShell as Administrator, enter the project directory, and complete the installation:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\Initialize-Project.ps1
.\scripts\Install-Core.ps1
```

Import the subscription and start:

```powershell
.\scripts\Import-SakuraSubscription.ps1 -Url <subscription-url>
.\scripts\Start.bat
```

The subscription URL is stored as `SubscriptionUrl` in `config/settings.local.json`. Configure `DirectDomains`, `ForeignDomains`, and `DomesticUpstream` in that file, then disable other VPN/proxy TUN adapters and the Windows system proxy before starting. Check the status after startup:

```powershell
.\scripts\Status.bat
```

Once the status is healthy, you can start using it. Run `.\scripts\Stop.bat` when you want to stop it.

## Everyday use

| Action | Command |
|---|---|
| Start | `.\scripts\Start.bat` |
| Stop | `.\scripts\Stop.bat` |
| Show status | `.\scripts\Status.bat` |
| Disable proxy (all direct) | `.\scripts\Disable-Proxy.bat` |
| Enable proxy | `.\scripts\Enable-Proxy.bat` |
| Enable automatic startup | `.\scripts\Install-Autostart.ps1` |
| Disable automatic startup | `.\scripts\Disable-Autostart.ps1` |
| List available nodes | `.\scripts\Select-SakuraNode.bat -List` |
| Pin a node (original name) | `.\scripts\Select-SakuraNode.bat -Node <tag>` |
| Automatic selection (regions/all) | `.\scripts\Select-SakuraNode.bat -Mode Auto -Scope regions` or `-Scope all` |
| List available regions | `.\scripts\Switch-SakuraRegion.ps1 -List` |
| Switch region (automatic mode) | `.\scripts\Switch-SakuraRegion.ps1 -Region <region>` |
| Desktop console | build with `.\scripts\Build-Gui.ps1`, then run `work\gui\publish\LocalGateway.Gui.exe` |

If the connection is unhealthy, run `.\scripts\Status.bat` first, then see [Maintenance and diagnostics](docs/MAINTENANCE.md).

## Desktop console (optional)

`gui/` contains a WPF desktop console that puts the everyday switches in one exe. It only calls the existing `scripts\*.ps1` files and reads `state\*.json`; it does not duplicate the control logic, and the bat entry points remain available.

Build it with:

```powershell
.\scripts\Build-Gui.ps1
```

The output is `work\gui\publish\LocalGateway.Gui.exe`. By default it requires the .NET 8 Desktop Runtime (installed with the SDK). Use `.\scripts\Build-Gui.ps1 -SelfContained` to bundle the runtime; the first such build needs NuGet access or a complete local package cache.

- If the console starts without administrator rights, a banner offers to restart it elevated, and service start/stop, full restarts, the autostart switch, and "Save and apply" on the rules page stay disabled until then. Proxy switching, node selection/filtering, subscription refresh, and the gateway-only restart work without elevation.
- The node page region selector only filters the table and defaults to all regions; it combines with the search filter. The test action covers only the visible nodes and runs once automatically at startup. Clicking a node row switches to it, while latency tests never change the active node. The active node is always shown above the table.
- The subscription page lists imported subscriptions as blocks, each with a name taken from the response's `Content-Disposition` filename (falling back to "主订阅") and used/total traffic when the provider returns `Subscription-Userinfo`; the subscription URL itself is never displayed.
- The rules page edits `DirectDomains` and `ForeignDomains`. "Save only" updates those two keys in `config/settings.local.json` and keeps the subscription URL and other overrides; "Save and apply" then performs a full service restart (including TUN) so the rules take effect, briefly interrupting existing connections.
- The exe can live anywhere. If the project root cannot be located automatically, it asks for the directory containing `scripts\` and `config\`.
- For development, pass a shadow directory with `--root <path>`; `--snapshot <file>` writes a read-only status snapshot without running any mutating script; `--instance <name>` runs alongside the everyday console.
- Subscription URLs, Authorization headers, and request contents are never written to the console log.

## Notes

- The first installation and TUN setup require administrator privileges.
- The project does not manage the system proxy. Disable the Windows system proxy and TUN mode in other VPN/proxy applications before starting.
- This project is for local use only. Do not expose it to the public internet.
- Do not publish subscription URLs, API keys, configurations, or logs.

## More documentation

- [Architecture and components (Chinese)](docs/ARCHITECTURE.md)
- [Ordinary application packet flow (Chinese)](docs/PACKET-FLOW.md)
- [Maintenance, diagnostics, and recovery (Chinese)](docs/MAINTENANCE.md)
- [Desktop console (Chinese)](docs/GUI.md)
- [Verification scope (Chinese)](docs/VERIFICATION.md)

## License

[GPL-3.0-or-later](LICENSE)

### Third-party notices

- **sing-box**: GPL-3.0-or-later. The binary is not committed; `scripts/Install-Core.ps1` downloads it from `bin/source.json` and verifies its SHA-256.
- **SakuraCat**: not bundled. The project only imports a user-provided Trojan subscription; the SakuraCat application is not a runtime dependency.
