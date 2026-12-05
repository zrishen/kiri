# local-gateway

简体中文 | [English](README.en.md)

local-gateway 是一个在本机运行的 Windows 网络入口，用来统一管理日常上网和代理分流。

## 有什么用

- 网关 TUN `tun` 接管系统 IP 流量，所有应用走同一套规则。
- `DirectDomains` 名单直连物理网卡。
- `ForeignDomains` 名单走 Sakura 国外节点。
- 其余域名走 `DomesticUpstream` 国内 VPS 兜底。
- 自动选择可用线路，节点异常时切换。
- 私有地址和局域网地址始终直连。
- 8799 只提供本地 HTTP/SOCKS 代理，不提供 AI 接口。

项目只在本机运行，不提供公共代理或公共 API。

## 项目结构

```text
config/      公共默认值、本机常驻配置和生成的 sing-box 配置（见 config/README.md）
scripts/     全部 PowerShell、CMD、BAT 文件
gateway/     Python 网关和路由逻辑
gui/         WPF 桌面控制台源码
bin/         sing-box 可执行文件和来源信息
docs/        架构、流量路径、维护和验证文档
tests/       单元测试
tools/       本地维护工具
state/       订阅、节点凭据和运行时状态
logs/        服务和 sing-box 日志
work/        本地工作与回滚材料，不提交
```

`gateway/` 的模块地图见 [`gateway/README.md`](gateway/README.md)。日常只需要编辑 `config/settings.local.json`；`config/settings.json` 是公共默认值，`config/config.json` 是生成物，说明见 [`config/README.md`](config/README.md)。

日常入口都在 `scripts/` 下，例如 `.\scripts\Start.bat`、`.\scripts\Status.bat` 和 `.\scripts\Stop.bat`。

## 使用前准备

- Windows 10/11 x64。
- PowerShell 5.1 或 PowerShell 7。
- Python 3.14。
- 管理员权限。
- 一个兼容的 Trojan 订阅地址。SakuraCat 应用不是运行依赖。

## 开始使用

在管理员 PowerShell 中进入项目目录，先完成安装：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\Initialize-Project.ps1
.\scripts\Install-Core.ps1
```

导入订阅并启动：

```powershell
.\scripts\Import-SakuraSubscription.ps1 -Url <subscription-url>
.\scripts\Start.bat
```

订阅地址会写入 `config/settings.local.json` 的 `SubscriptionUrl`。启动前请在该文件配置 `DirectDomains`、`ForeignDomains` 和 `DomesticUpstream`，并关闭其他 VPN/代理软件的 TUN 和 Windows 系统代理。启动后查看状态：

```powershell
.\scripts\Status.bat
```

状态正常即可开始使用。需要停止时运行 `.\scripts\Stop.bat`。

## 日常操作

| 操作 | 命令 |
|---|---|
| 启动 | `.\scripts\Start.bat` |
| 停止 | `.\scripts\Stop.bat` |
| 查看状态 | `.\scripts\Status.bat` |
| 关闭代理（全部直连） | `.\scripts\Disable-Proxy.bat` |
| 恢复代理 | `.\scripts\Enable-Proxy.bat` |
| 开启自启 | `.\scripts\Install-Autostart.ps1` |
| 取消自启 | `.\scripts\Disable-Autostart.ps1` |
| 查看可选节点 | `.\scripts\Select-SakuraNode.bat -List` |
| 手动固定节点（保持原名） | `.\scripts\Select-SakuraNode.bat -Node <节点标签>` |
| 自动选择（地区/全部） | `.\scripts\Select-SakuraNode.bat -Mode Auto -Scope regions` 或 `-Scope all` |
| 查看可选地区 | `.\scripts\Switch-SakuraRegion.ps1 -List` |
| 切换地区（自动模式） | `.\scripts\Switch-SakuraRegion.ps1 -Region <地区名>` |
| 桌面控制台 | `.\scripts\Build-Gui.ps1` 构建后运行 `work\gui\publish\LocalGateway.Gui.exe` |

如果连接异常，先运行 `.\scripts\Status.bat` 查看当前状态，再参考[维护与诊断](docs/MAINTENANCE.md)。

## 桌面控制台（可选）

`gui/` 下是一个 WPF 桌面控制台，把日常开关集中到一个 exe。它只调用现有 `scripts\*.ps1` 并读取 `state\*.json`，不复制业务逻辑，bat 入口保持可用。

构建：

```powershell
.\scripts\Build-Gui.ps1
```

产物在 `work\gui\publish\LocalGateway.Gui.exe`，默认依赖 .NET 8 Desktop Runtime（本机安装 SDK 时已包含）。需要单文件自带运行时可用 `.\scripts\Build-Gui.ps1 -SelfContained`，首次构建需要能访问 NuGet 或完整的本地包缓存。

- 首次启动若未以管理员运行，窗口顶部会提示，且启动/停止服务、完整重启、自启和规则「保存并应用」按钮置灰。代理切换、节点切换与筛选、订阅刷新和只重启网关可以直接使用；点击“以管理员身份重启”并在 UAC 中允许后，置灰按钮恢复可用。
- 节点页的地区下拉只筛选下方表格，默认「全部地区」；搜索和地区筛选叠加。「测试」只测试筛选后展示的节点，控制台启动时会自动测试一次。点击节点行即切换节点，延迟测试不会切换节点。表格上方固定显示当前节点。
- 订阅页按块显示已导入订阅的名称（取自订阅响应 `Content-Disposition`，缺失时为「主订阅」）和已用/总量流量（服务商返回 `Subscription-Userinfo` 时），订阅地址本身不会显示。
- 规则页可以编辑 `DirectDomains` 和 `ForeignDomains`。「仅保存」只写入 `config/settings.local.json`，保留订阅地址等其他配置；「保存并应用」会随后完整重启服务（含 TUN），让规则直接生效，并短暂中断现有连接。
- exe 可以放在任意位置；无法自动定位项目根时会要求选择包含 `scripts\` 和 `config\` 的目录。
- 开发验证可指定影子目录：`LocalGateway.Gui.exe --root C:\path\to\shadow`；`--snapshot <文件>` 只读导出状态，不执行任何变更脚本；`--instance <名称>` 可与日常控制台并存。
- 桌面控制台不会把订阅地址、Authorization 或请求内容写入日志。

## 注意事项

- 首次安装和启用 TUN 需要管理员权限。
- 项目不接管系统代理；请关闭 Windows 系统代理和其他 VPN/代理软件的 TUN 模式。
- 项目仅供本机使用，不要把入口暴露到公网。
- 不要公开订阅链接、API Key、配置或日志。

## 更多文档

- [架构与组件](docs/ARCHITECTURE.md)
- [普通应用流量路径](docs/PACKET-FLOW.md)
- [维护、诊断与恢复](docs/MAINTENANCE.md)
- [桌面控制台](docs/GUI.md)
- [验证范围](docs/VERIFICATION.md)

## License

[GPL-3.0-or-later](LICENSE)

### 第三方声明

- **sing-box**：GPL-3.0-or-later。项目不把二进制提交进 Git；`scripts/Install-Core.ps1` 按 `bin/source.json` 下载并校验 SHA-256。
- **SakuraCat**：不随项目分发；只导入用户自己的 Trojan 订阅，运行时不依赖 SakuraCat 应用。
