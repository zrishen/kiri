# 桌面控制台

`gui/` 是一个 WPF 桌面控制台，把 README 里的日常开关集中到一个 exe。它不替代网关、TUN 或 PowerShell 脚本，只是一个展示状态和按顺序调用脚本的外壳。

## 设计边界

- 不复制业务逻辑。启动、停止、重启、代理切换、节点和订阅操作仍调用 `scripts\*.ps1`。
- 不直接操作 sing-box、TUN、路由、DNS、防火墙或 PID/运行时状态文件。
- bat 入口全部保留，CLI 和排障流程不受影响。
- 只读取 `config/settings.json`、`config/settings.local.json`（仅取端口和 TUN 名）以及 `state\*.json`。
- 不显示、不记录订阅 URL、controller secret、Authorization 或节点凭据。操作日志中的 URL 和 Bearer token 会被替换为 `[URL]` / `[REDACTED]`。

## 构建与运行

```powershell
.\scripts\Build-Gui.ps1
.\work\gui\publish\LocalGateway.Gui.exe
```

- 默认发布为 `win-x64` 框架依赖单文件，目标机需要 .NET 8 Desktop Runtime（安装 SDK 时已包含）。
- `-SelfContained` 可生成自带运行时的单文件；首次构建需要能访问 NuGet 或完整的本地包缓存。
- 需要 .NET 8 SDK 才能构建。仓库只提交 `gui/` 源码，不提交 `bin/`、`obj/` 或发布产物。
- `gui/NuGet.config` 清空了远程包源，避免在 nuget.org 不可达时 restore 长时间卡住；项目本身没有第三方 NuGet 依赖。
- 图标由 `.\scripts\Build-Icon.ps1` 生成：`gui\Assets\local-gateway.ico` 用于 EXE、窗口和托盘，`local-gateway.png` 用于侧栏品牌图。重新生成不需要设计工具。

## 权限模型

程序以 `asInvoker` 启动，因此查看状态和大部分日常操作不需要 UAC。窗口顶部检测到非管理员权限时会显示提示条，点击“以管理员身份重启”会以 `runas` 重新启动自身，通过 `--wait-for-pid` 等旧实例退出后获取单实例互斥锁；UAC 被取消时旧实例继续以普通权限运行。

普通权限下可直接执行的脚本：

- 代理模式切换（`Set-ProxyMode.ps1`）
- 节点、地区选择
- 订阅刷新和导入
- 只重启 Python 网关（`Restart-Gateway.ps1`）

需要管理员权限的脚本：

- 启动/停止服务（计划任务以最高权限运行）
- 完整重启（含 TUN）
- 启用/关闭开机自启

未提权时上述按钮会置灰，悬停提示先提权；顶部提示条中的“以管理员身份重启”在空闲时可用，且不受节点测速影响。这样既避免每次查看状态都弹 UAC，也避免“停止成功、启动被 UAC 拒绝”导致服务停在半途。`state/` 和 `config/settings.local.json` 的 ACL 允许当前用户修改，因此普通权限下的节点、订阅和代理操作可以正常写入。

## 覆盖的操作

| 区域 | 操作 | 调用的脚本 |
|---|---|---|
| 服务控制 | 启动 | `scripts\Start.ps1` |
| 服务控制 | 停止 | `scripts\Stop.ps1` |
| 服务控制 | 完整重启（含 TUN） | `scripts\Restart-Service.ps1` |
| 服务控制 | 只重启 Python 网关 | `scripts\Restart-Gateway.ps1` |
| 代理 | 规则分流 / 全部直连 | `scripts\Set-ProxyMode.ps1 -Mode Rule\|Direct` |
| 自启 | 启用 / 关闭 | `scripts\Install-Autostart.ps1` / `scripts\Disable-Autostart.ps1` |
| 订阅 | 强制刷新 | `scripts\Update-SakuraUpstream.ps1 -Force` |
| 订阅 | 导入地址 | `scripts\Import-SakuraSubscription.ps1 -Url <url>` |
| 规则 | 编辑直连/国外分流域名 | `scripts\Set-RuleDomains.ps1 -Payload <临时文件>` |
| 节点 | 自动选择 / 手动固定 / 应用前扫描 / 点击行切换 | `scripts\Select-SakuraNode.ps1` |

停止、完整重启、关闭自启、强制刷新、导入、手动固定节点和「应用前扫描」都有二次确认。完整重启会明确提示中断长连接。

节点页的地区下拉只筛选下方表格，默认「全部地区」；它与自动选择的「地区池 / 全部节点」范围无关。地区筛选和搜索框同时生效，延迟测试只测试筛选后展示的节点。「应用前扫描」在点击「应用自动选择」时先重新扫描候选节点，否则直接使用已有测速结果应用。

## 节点延迟测试

节点页的「测试」按钮通过 sing-box 控制器的只读延迟接口探测当前搜索筛选后展示的节点：

```text
GET /proxies/{tag}/delay?url=https://www.gstatic.com/generate_204&timeout=5000
```

- 只读取延迟，不切换当前节点、不修改配置；controller secret 从 `state/controller-secret.txt` 读取，不显示、不写日志。
- 控制台启动后会自动对当前展示的节点跑一次延迟测试；测试期间可点「停止」取消。
- 最多 4 个节点并发；测试期间可点「停止」。
- 只测试当前地区和搜索筛选后列表里实际展示的节点；想测单个节点时，先按名称、标签或地区筛选到它再点「测试」。
- 绿色为成功延迟，红色为超时或失败，悬停可看原因。
- 点击节点行会直接切换当前节点（行高亮），不弹确认；切换期间按钮和再次点击都会被暂时禁用。
- 表格上方固定显示当前节点及健康信息，即使当前节点不在当前筛选结果或滚动区域外也能看到。

## 规则名单

「规则」页编辑 `DirectDomains`（直连）和 `ForeignDomains`（国外节点）两份域名名单。每行一个域名，空行和 `#` 开头的行会忽略；保存时会校验、去重并转为小写，不接受协议、端口、路径或通配符。

- 「仅保存」通过 `scripts\Set-RuleDomains.ps1` 写入 `config/settings.local.json`，只替换这两个键，保留订阅地址、上游凭据和其他本地覆盖；不会重启服务。
- 「保存并应用」在保存后立即调用 `Restart-Service.ps1` 完整重启服务（含 TUN），重新生成配置使规则直接生效；过程会短暂中断现有连接，通常需要 30–90 秒。
- 保存只需要普通权限；完整重启需要管理员权限。普通权限下先用「仅保存」写入配置，提权后再点击「保存并应用」。
- 页面上的「撤销修改」恢复为上次读取或保存的文本。

## 状态来源

| 数据 | 来源 |
|---|---|
| 服务 Phase、PID | `state\status.json` |
| 代理模式、foreign、地区/节点与分流统计 | `state\mode.json`（`mode`、`foreign`、`region`、`node_name`、`node`、`direct_domains`、`foreign_domains`、`domestic_configured`） |
| 当前选路与健康 | `state\sakura-selection.json`、`state\sakura-health.json` |
| 订阅名称、节点数、更新时间与流量 | `state\sakura-subscription.json`（`name` 来自 `Content-Disposition`，`traffic` 来自 `Subscription-Userinfo`） |
| 节点目录与地区 | `state\sakura-outbounds.json` |
| 节点延迟（手动触发） | sing-box controller `http://127.0.0.1:<ControllerPort>/proxies/{tag}/delay` |
| 网关 HTTP 可达性与模式（仅快照） | `http://127.0.0.1:<PublicPort>/__status` |
| 端口监听 | 本机 TCP 连接探测（PublicPort、MixedPort、ControllerPort） |
| TUN | `NetworkInterface`，匹配配置的 TUN 名 |
| 开机自启 | `Get-ScheduledTask -TaskName UnifiedSingBox` |

每 5 秒刷新一次轻量状态；每 30 秒查询一次计划任务。操作完成后立即强制刷新。所有文件读取都容忍缺失、半写入和 JSON 错误。

订阅页把已导入的订阅按块展示，每个块显示名称、已用/总量和独立的「强制刷新」。名称取自订阅响应 `Content-Disposition` 的 filename；缺失时显示「主订阅」。流量来自 `Subscription-Userinfo` 响应头，只在下一次订阅刷新成功时更新；服务商不返回该头时显示「—」。界面不显示订阅 URL。当前后端仍只保存一个订阅地址，界面已按列表结构组织，后续扩展多订阅时需要同时调整配置、节点 tag 和状态文件。

## 执行模型

- 所有变更脚本串行执行，按钮在操作期间禁用。
- PowerShell 通过 `-EncodedCommand` 调用，避免中文节点名和 URL 的引号问题。
- 强制 PowerShell 和 Python 子进程使用 UTF-8，避免中文乱码。
- 脚本输出只写入 `logs\gui.log`；界面不显示操作日志。日志超过 1 MB 轮转。
- 关闭窗口会最小化到系统托盘，托盘菜单可快速启动/停止服务。操作进行中禁止退出。

## 影子验证与诊断

```powershell
# 只读状态快照，不执行任何变更脚本
.\work\gui\publish\LocalGateway.Gui.exe --snapshot .\work\temp\gui-snapshot.json --root C:\path\to\shadow
```

- `--root <path>` 指向包含 `scripts\` 和 `config\` 的影子副本，避免状态和脚本落到生产目录。
- `--snapshot <file>` 导出服务、端口、TUN、模式（含 `foreign` 与分流统计）、节点、订阅和节点目录计数，不弹窗、不调用变更脚本。
- `--instance <name>` 为单实例互斥锁加独立后缀，可以在不关闭日常控制台的情况下启动影子界面做 UI 验证。验证期间只点击只读操作，不触发启动、停止、重启、切换等变更。
- 不带 `--root` 时，程序从 exe 所在目录向上查找项目根；找不到时弹出目录选择框，并把结果保存到 `%LOCALAPPDATA%\local-gateway-gui\root.txt`。影子验证后如需恢复默认根目录，重新启动日常实例或删除该文件即可。

## 已知限制

- 仓库内没有自动化 UI 测试项目。验证覆盖编译、`--snapshot`、影子根目录、mock controller 和 UI Automation 驱动的节点延迟测试；提权、真实上游和变更按钮仍需要人工确认。
- 托盘图标使用 WinForms `NotifyIcon`，因此项目同时启用 `UseWPF` 和 `UseWindowsForms`。
- 自包含单文件体积较大（包含 .NET 运行时），启动首次解压可能比普通 exe 慢。
- `gui.log` 只记录控制台操作，不替代 `logs\service.log`、`logs\gateway.stderr.log` 或 sing-box 日志。

## 文件地图

```text
gui/
  LocalGateway.Gui.csproj
  app.manifest             asInvoker、PerMonitorV2、longPathAware
  Assets/                  应用图标与侧栏品牌图
  App.xaml(.cs)            单实例、--root/--snapshot/--instance、提权重启
  MainWindow.xaml(.cs)     界面、托盘、关闭到托盘
  Models/                  配置、状态、节点/地区选项
  Services/                脚本执行、状态读取、端口/TUN/HTTP 探测、controller 延迟探测、日志
  ViewModels/              MainViewModel、节点行与命令封装
scripts/Build-Gui.ps1      构建入口
scripts/Build-Icon.ps1     生成 ICO 与侧栏 PNG
```
