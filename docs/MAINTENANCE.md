# 维护指南

以下命令均在项目根目录运行。所有 PowerShell、CMD、BAT 文件都位于 `scripts/`，包括日常启动、停止、重启、状态、安装、订阅和诊断脚本。需要 TUN 的操作请在管理员 PowerShell 中执行。

## 初始化

```powershell
.\scripts\Initialize-Project.ps1
.\scripts\Install-Core.ps1
```

初始化只写 `config/settings.local.json`，不会把网卡名或个人 Python 路径写入仓库文件。

## 常用命令

| 操作 | 命令 |
|---|---|
| 启动 | `.\scripts\Start.bat` |
| 停止 | `.\scripts\Stop.bat` |
| 完整重启（Stop 后立即 Start） | `.\scripts\Restart-Service.bat` |
| 只重启网关进程（不重启核心） | `.\scripts\Restart-Gateway.bat` |
| 状态 | `.\scripts\Status.bat` |
| 关闭代理（全部直连，TUN 保持） | `.\scripts\Disable-Proxy.bat` |
| 恢复代理 | `.\scripts\Enable-Proxy.bat` |
| 健康检查 | `$python -B .\scripts\Health.py` |
| 开启自启 | `.\scripts\Install-Autostart.ps1` |
| 取消自启 | `.\scripts\Disable-Autostart.ps1` |
| 导出/查看地区 | `.\scripts\Switch-SakuraRegion.ps1 -List` |
| 切换地区 | `.\scripts\Switch-SakuraRegion.ps1 -Region 日本` |
| 清理临时文件预览 | `.\scripts\Clean-Workspace.ps1` |

## 订阅与节点

```powershell
.\scripts\Import-SakuraSubscription.ps1
.\scripts\Update-SakuraUpstream.bat -Force
.\scripts\Apply-Upstream.ps1
```

`scripts\Import-SakuraSubscription.ps1` 不传 `-Url` 时复用 `config\settings.local.json` 里的 `SubscriptionUrl`；该地址兼容 Trojan 订阅，不限于 Sakura。订阅地址和 `DomesticUpstream` 等本机配置写入该文件，节点凭据只写入 `state/`，不读取 SakuraCat 应用配置。

生成配置、TUN 或入站变化必须执行一次完整的 `scripts\Restart-Service.bat` 才会重新生成并加载 `config/config.json`。
`Restart-Gateway.bat` 只重启 Python 网关进程，不重启 sing-box 核心，也不会应用新的 TUN 或路由配置。

完整重启必须使用 `Restart-Service.bat` 或把 `Stop.bat` 和 `Start.bat` 放在同一条命令里连续执行。
不要把停止和启动拆成两次等待，否则本机连接可能中断而无法再发起后续命令。
脚本会等待 8799 和 `state/status.json` 的 `Phase=running`，结果写入 `state/service-restart.json`。

国外上游是 Sakura 订阅；未命中直连和国外名单的流量由 `DomesticUpstream` 国内 VPS 兜底。

## 节点选择模式

节点选择分两种模式，运行状态保存在 `state/node-selection.json`：

```powershell
# 查看节点原始名称、标签和当前节点
.\scripts\Select-SakuraNode.bat -List

# 查看当前模式
.\scripts\Select-SakuraNode.bat -Status

# 手动固定一个节点，节点名和标签保持订阅原样，不自动切换
.\scripts\Select-SakuraNode.bat -Node sakura-065

# 恢复自动选择：只使用 SakuraSelectionRegions 中的地区
.\scripts\Select-SakuraNode.bat -Mode Auto -Scope regions -Now

# 自动选择全部地区
.\scripts\Select-SakuraNode.bat -Mode Auto -Scope all -Now
```

手动模式只应用一次选择，后续健康检查不会改节点；节点不可用时需要手动重新选择。自动模式的地区范围由 `SakuraSelectionRegions` 控制，`Scope=all` 时使用订阅中的全部地区（仍跳过倍消耗节点）。`-Now` 会让自动模式立即执行一次完整选速；不传时运行中的网关会在约 30 秒内读取新状态。

手动模式下 `Switch-SakuraRegion.ps1 -Region ...` 会拒绝执行，避免它误以为在切换地区、实际却被手动节点覆盖。需要先运行 `Select-SakuraNode.bat -Mode Auto`。

## 入口目录

- 目录文件：`state/sakura-endpoints.json`
- 可选部署种子：`state/sakura-endpoint-seeds.json`
- 运行配置：`state/sakura-outbounds.runtime.json`
- 清理统计：目录里的 `last_cleanup`
- 短期墓碑过滤：目录里的 `last_run.retired_filter`

维护参数：

| 参数 | 默认 | 说明 |
|---|---:|---|
| `SakuraEndpointRefreshMinutes` | 60 | 候选全集刷新周期 |
| `SakuraEndpointProbeCandidatesPerNode` | 8 | 每节点最多探测数 |
| `SakuraEndpointHistoryPerHost` | 24 | 活跃入口 + 墓碑总上限 |
| `SakuraEndpointSuccessRetentionDays` | 30 | 最近成功入口保留期 |
| `SakuraEndpointFailureRetentionDays` | 7 | 失败入口与墓碑保留期 |

订阅更新后旧节点会被清理，不会无限积累。

当前默认 `SakuraFailoverOnly=true`：只做故障回退，不做日常主动优选。当前节点每 5 分钟通过本地混合代理下载 64 KiB 健康样本，并访问 ChatGPT 验证同一出口；正常或只是低速时保持当前节点不动。只有连接/读取中断，或 ChatGPT 不可达连续出现两次时，才比较当前节点和上次完整测速的前三名（并额外纳入池内其他地区各两个），按 60/120/300/600/1200/1800 秒退避。低分节点之间要求分数高 0.08 且有效速度高 10%；高分节点要求更大优势。切换继续观察两轮；原节点断流时，可连通且 ChatGPT 可达的新节点即使低于门槛也保留。定向恢复找不到候选时，只有当前节点断流或 ChatGPT 不可达才会再做一次有界全池扫描，避免卡在不可用节点；这不是定时优选。需要主动挑最快节点时可手动执行 `python -B gateway/upstream/latency_selector.py --once`；把 `SakuraFailoverOnly` 设为 `false` 会恢复每 60 分钟完整测速和低速切换，完整测速按评分选择，并通过 HTTPS、TUN 和 ChatGPT 验证。相关参数为 `SakuraMinimumEffectiveKBps`、`SakuraMinimumBodyKBps`、`SakuraMaxFirstByteMs`、`SakuraHealthyScore`、`SakuraSwitchScoreMargin`、`SakuraSwitchRatio`、`SakuraRecoveryBackoffSeconds` 和 `SakuraRecoveryMaxSeconds`。

回滚前会分别验证原节点和新节点：控制器不可达时保留观察且不拉黑；原节点可用时切回，只有新节点确实不可用才拉黑；原节点不可用而新节点可用则保留新节点；两边都不可用才拉黑双方并立即触发定向恢复。单个节点的多个入口会逐个重试，单入口失败只进入 60 秒内存冷却，节点所有入口都失败才被拒绝。

`SakuraSelectionRegions` 定义自动选择的地区池，当前为 `["美国", "新加坡", "日本"]`。三个地区的全部非倍消耗节点平等参与，其他地区不会自动使用。`SakuraRegion` 只作为手动切换的默认地区。订阅刷新后如果地区或节点消失，选择器会安全跳过并继续使用池内其他节点。

扫描参数：`SakuraCandidateProbeLimit`（默认 20）限制进入质量验证的候选数，`SakuraScanBudgetSeconds`（默认 180）限制质量阶段总耗时，`SakuraRejectionSeconds`（默认 300）是失败节点冷却，`SakuraRestoreVerifySeconds`（默认 15）是回滚验证预算，`SakuraProbeTimeoutSeconds` 是单次入口探测超时。完整测速候选还会过滤掉当前 `config/config.json` 中不存在的节点，避免订阅刷新期间探针配置缺项。

运行状态位于 `state/sakura-health.json`，包含最近一次健康结果、连续失败次数、恢复退避和待观察切换；不记录节点凭据或完整请求。`state/sakura-selection.json` 是完整测速快照，`state/mode.json` 的当前节点以 sing-box 控制器实时值为准。进程重启时若存在待观察切换，会先完成一次健康观察；默认故障回退模式下观察结束后只做健康检查，不执行全量优选。

## TUN 与系统代理

- 网关 TUN `tun` 是唯一数据面，普通应用流量由系统路由进入 sing-box。
- 路由分三路：`DirectDomains` 走 `direct`，`ForeignDomains` 走 `sakura`，其余走 `domestic`（`DomesticUpstream`）。
- `DirectDomains` 默认使用物理网卡的 IPv4 DNS；网卡没有可用 DNS 时使用 `china-dns`。私有地址和局域网地址始终直连。
- 项目不读取、不写入、不恢复 Windows 系统代理；请关闭系统代理和其他代理软件的 TUN，避免绕过或冲突。
- 检测到其他 TUN 时服务进入 `blocked`，不会退回系统代理或直连。
- `state/mode.json` 的 `mode` 默认是 `Rule`，运行 `Disable-Proxy.bat` 后为 `Direct`，运行 `Enable-Proxy.bat` 后恢复 `Rule`；`foreign` 为 `subscription`；`embedded_state` 显示 `ready`、`file-only`、`core-only` 或 `unavailable`。
- 代理开关记录在 `state/proxy-mode.txt`，重启后生成配置会沿用上次的 `Rule` 或 `Direct`。

## 日志与诊断

| 文件 | 内容 |
|---|---|
| `state/status.json` | 服务、核心和网关 PID |
| `state/mode.json` | 当前模式、节点、上游和代理归属 |
| `state/sakura-selection.json` | 最近一次普通流量选线结果 |
| `logs/service.log` | 常驻服务生命周期 |
| `logs/gateway.stderr.log` | Python 网关错误 |
| `state/gateway-restart.json` | 最近一次 `Restart-Gateway.bat` 结果 |
| `state/service-restart.json` | 最近一次 `Restart-Service.bat` 结果 |
| `logs/sing-box.log` | sing-box 运行日志 |

日志不要直接公开，其中可能包含访问域名、节点地址和本机时间。

`state/status.json` 记录 `CorePid`、`GatewayPid`、`PublicPort` 和 `Phase`，`state/gateway.json` 记录网关进程的 PID、启动时间和 `ServiceVersion`。客户端始终使用 `PublicPort`（默认 `8799`），只有一个 `unified_gateway.py` 进程监听该端口。`Restart-Gateway.bat` 校验 PID 身份后写入 `state/gateway-restart.request`，由有权限的 `scripts/Service.ps1` 停止并拉起网关进程，再等待新 PID 和 `8799` 就绪。调用方不需要管理员权限；重启期间新连接会短暂失败，已经建立的单条流无法跨进程迁移。sing-box 核心和 TUN 不受影响。

## 恢复

```powershell
.\scripts\Stop.bat
.\scripts\Start.bat
```

需要回到旧配置时，从 `work/rollback/` 恢复对应的 `config.json.previous` 或 `settings.local.json` 备份，再启动服务。执行恢复前先确认没有其他请求依赖当前网关。

## 测试

```powershell
$python = (Get-Content .\config\settings.local.json -Raw | ConvertFrom-Json).PythonPath
& $python -B -m unittest discover -s tests
```

测试使用本地模拟服务，不访问真实第三方 API，也不修改 TUN 或系统代理。

## 测速与维护的连接保护

完整选速使用 `gateway/upstream/isolated_probes.py` 启动短暂的无 TUN 核心，各候选使用独立回环端口。
下载依次执行，避免本机带宽竞争。初测前三名分别取三次样本的中位数，之后才在真实路径验证最终候选。
探测进程和含节点配置的临时目录会在退出时清理；探测失败时保留主路由。

健康检查与 TUN 检查都按 HTTP 解码后的完整正文计算有效吞吐，并计入建连和首字节等待。
TUN 检查拒绝截断正文，支持 HTTP chunked 传输解码。`effective_throughput_kbps` 用于健康门槛和节点排序；
`throughput_kbps` 只表示握手后的正文速度，用于判断慢在建连还是传输。完整测速也遵守失败候选的
`SakuraRejectionSeconds` 冷却（默认 5 分钟）。

入口目录变化只暂存新配置，不再为定时更新立即重启健康核心。
`gateway/upstream/core_refresh.py` 只有在 15 分钟内的健康记录显示恢复失败、且没有待观察切换时，
才允许应用待更新配置；缺少健康记录时延后处理。应用配置会重启核心并短暂中断所有 TUN 流量，
手动重启和下次启动也会加载磁盘上的新配置。

`scripts/Generate-Config.ps1` 先把新配置写入 `config/config.json.stage`，经 `stable_json.py` 规范化和
`sing-box check` 校验后才原子替换；校验或写入失败保留旧 `config/config.json`。
