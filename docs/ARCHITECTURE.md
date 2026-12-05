# 架构

local-gateway 在本机以网关 TUN 作为主数据面：所有 IP 包进入 sing-box，Sakura 订阅提供国外节点，`DomesticUpstream` 提供国内 VPS 兜底。项目不接管系统代理，也不依赖 SakuraCat 应用。

## 数据流

```text
应用
├─ 系统路由 → tun TUN → sing-box
│                 ├─ DirectDomains / 私有地址 / 局域网 → direct
│                 ├─ ForeignDomains → sakura 国外节点
│                 └─ 其余流量 → domestic（国内 VPS）
└─ 显式 HTTP/SOCKS 代理 127.0.0.1:8799
   └─ HTTP / CONNECT / SOCKS5 → 127.0.0.1:12550 → sing-box
```

`8799` 只提供本地代理入口和 `/__health`、`/__status` 查询；不再提供 AI API。普通应用流量由 TUN 透明接管，系统代理应保持关闭。普通应用流量的分步说明见 [PACKET-FLOW.md](PACKET-FLOW.md)。

## 主要组件

| 路径 | 职责 |
|---|---|
| `gateway/server/unified_gateway.py` | 唯一网关进程：本地 HTTP/SOCKS 转发和状态查询 |
| `gateway/server/status_monitor.py` | 订阅、当前节点、国外上游和实时模式写入 |
| `scripts/Generate-Config.ps1` | 生成 sing-box 三路分流配置；不直接手改 `config/config.json` |
| `gateway/upstream/sakura_subscription.py` | 订阅解析、地区分组和节点出站生成 |
| `gateway/upstream/endpoint_catalog.py` | 入口 IP 发现、TCP/TLS 探测、健康选择和过期清理 |
| `gateway/upstream/route_policy.py` | 节点评分、切换迟滞和恢复退避 |
| `gateway/upstream/latency_selector.py` | 国外节点测速、定向恢复与切换 |
| `gateway/upstream/core_refresh.py` | 路由恢复失败后的配置重载决策 |
| `scripts/Service.ps1` | 常驻服务、内核/网关监督和配置刷新 |
| `scripts/` | 全部 PowerShell、CMD、BAT 文件：入口、运行时和维护脚本 |

## 单网关进程

客户端只使用 `127.0.0.1:8799`。`unified_gateway.py` 直接监听这个端口，把 HTTP、CONNECT 和 SOCKS5 原样转发到 sing-box mixed 入站；它不是 HTTP 解密代理，也不处理 AI 请求。`scripts/Service.ps1` 监督这个进程；进程退出后约 500 ms 自动拉起。

没有热备后端或滚动刷新。网关重启会有短暂中断，已经建立的 TCP/TLS 流会结束；`scripts/Restart-Gateway.bat` 只重启网关进程，sing-box 核心和 TUN 保持不变。涉及 `scripts/Service.ps1`、生成配置、TUN 或系统路由的修改使用 `scripts/Restart-Service.bat` 完整重启：它在同一个进程中连续执行 `scripts/Stop.bat` 和 `scripts/Start.bat`，避免停止后调用方连接中断而无法再发起启动。

核心刷新策略只读取本机的 `state/sakura-health.json`，不再聚合多个后端。

## 配置层次

1. `config/settings.json`：可公开的默认值。
2. `config/settings.local.json`：当前机器的覆盖值，位于 `.gitignore`。
3. `config/config.json`：由配置生成器产出，包含本机控制口令，不提交。
4. `state/`：订阅解析结果、节点凭据、入口历史、运行状态和密钥，不提交。

Python 使用 `gateway/core/settings_config.py` 合并前两层；PowerShell 使用 `scripts/Common.ps1` 的相同规则。

## 三路分流

`scripts/Generate-Config.ps1` 按顺序生成路由规则：

1. `clash_mode=Direct`：全部直连。
2. `DirectDomains`：`direct` 出站，绑定物理网卡。
3. `ForeignDomains`：`sakura` 选择器。
4. `ip_is_private`、`lan`、`local`：`direct`。
5. 其余：`domestic`，即 `DomesticUpstream`。

`DirectDomains` 和 `ForeignDomains` 是域名后缀列表，`example.com` 匹配其子域名。直连域名默认使用物理网卡的 IPv4 DNS；网卡没有可用 DNS 时使用 `china-dns`。`ForeignDomains` 的 DNS 走 `remote-dns`（经 `sakura`），其余使用 `china-dns`。

`DomesticUpstream` 是必需的单条出站对象，不能是 `selector` 或 `urltest`；生成时会固定 tag 为 `domestic` 并绑定物理网卡。

## TUN 与系统代理

- 生产配置始终包含 TUN 入站，接口名为 `tun`，地址为 `172.31.255.1/30` 和 `fdfe:dcba:9876::1/120`。
- 默认模式为 `Rule`；`Disable-Proxy.bat` 切换到 `Direct`，TUN 保持运行但普通流量全部直连，`Enable-Proxy.bat` 恢复 `Rule`。
- 项目不读取、不写入、不恢复 Windows 系统代理；系统代理应由用户或其他软件保持关闭。
- 如果检测到其他 TUN（例如 `tun0`、`Meta` 或 `sing-tun`），服务不会启动自己的核心，状态进入 `blocked`，不会退回系统代理或直接连接。
- 停止服务会释放自有核心和 TUN；流量回到系统路由表，不会自动改回其他代理模式。

## 节点与入口选择

节点选择分为手动和自动，状态保存在 `state/node-selection.json`。手动模式固定用户选择的原始节点标签和名称，不做自动改名，也不因健康检查自动切换；自动模式按地区白名单或全部地区选择。设置中的 `SakuraNodeSelectionMode`、`SakuraAutoScope` 和 `SakuraManualNode` 只作为没有运行状态时的默认值。

订阅中的节点先组成 `sakura → 地区组 → 节点`。若节点有多个健康入口，节点本身会变成入口级 `urltest`：

```text
sakura-region-us
└─ sakura-067 (urltest)
   ├─ sakura-067-ep1 → entry IP A
   └─ sakura-067-ep2 → entry IP B
```

- 地区池：`SakuraSelectionRegions` 当前为美国、新加坡和日本。三个地区共同测速，不设置美国优先权；其他地区不参与自动选择。
- 节点层：默认 `SakuraFailoverOnly=true`，运行期间不执行周期性主动优选；完整测速只在启动时当前节点不可用、故障恢复需要或手动执行 `--once` 时进行。独立的无 TUN 核心为可达候选提供独立回环入口，测速不改变主选择器。初测按控制延迟排序后最多取 `SakuraCandidateProbeLimit`（20）个候选，前三名各测三次取中位数，按有效吞吐、正文吞吐、首字节和稳定性计算分数；正文速度用于诊断握手后的传输效率。质量阶段还会探测 Google Cloud Code API（`daily-cloudcode-pa.googleapis.com`），自动模式优先选择可访问的候选，避免选到只能访问 ChatGPT 的节点。质量阶段受 `SakuraScanBudgetSeconds`（180）总预算约束，超时只返回已验证结果。候选切入主路由后再验证 TUN 和 ChatGPT。失败候选冷却默认为 5 分钟（`SakuraRejectionSeconds`）。把开关设为 `false` 可恢复每 60 分钟的完整优选。
- 节点恢复：每 5 分钟检查当前节点，默认有效吞吐下限 15 KB/s、正文下限 30 KB/s，并计算 0–1 分数；默认故障回退模式下，低速但可用的节点保持不变，只有连接/读取中断或 ChatGPT 不可达连续出现两次才触发恢复；设为 `false` 时连续两次低分也会触发。恢复时只比较当前节点和上次完整测速的前三名（并额外纳入池内其他地区各两个），并按 60/120/300/600/1200/1800 秒退避。低分节点之间要求分数高 0.08 且有效速度高 10%；高分节点要求更大优势，避免近似节点振荡。切换继续观察两轮；原节点断流时，可连通且 ChatGPT 可达的新节点即使低于门槛也保留。定向恢复找不到候选时，只有当前节点断流或 ChatGPT 不可达才会再做一次有界全池扫描，避免卡在不可用节点；这不是定时优选。
- 回滚验证：两轮观察结束后，回滚前会通过节点自己的入口和 ChatGPT 探测验证原节点与新节点。控制器不可达时保留观察、不拉黑；原节点可用则切回，只有新节点确实不可用（断流或 ChatGPT 不可达）才拉黑；原节点不可用而新节点可用时保留新节点；两边都不可用才拉黑双方并立即触发定向恢复，不再等待下一个健康周期。
- 入口层：sing-box 每 5 分钟检查候选入口；入口切换仍由单个节点的 `urltest` 完成。选择器按节点的全部入口逐个重试，单个死入口只进入 60 秒内存冷却，不会拉黑整个节点；只有所有入口都失败才拒绝节点。
- 入口目录：默认每 60 分钟刷新 DNS 和候选。更新先保存到磁盘，健康主路由不重启；只有新鲜健康记录显示恢复失败时才重启应用。
- 历史清理：成功入口 30 天、失败入口 7 天、每域名合计最多 24 条。
- 重启恢复：选择器启动时如果存在待观察切换，先完成一次健康观察；默认故障回退模式下观察结束后只做健康检查，不执行全量优选。把 `SakuraFailoverOnly` 设为 `false` 时，30 秒后执行完整测速。不会因为进程重启丢弃回滚保护。

## 凭据边界

- `state/controller-secret.txt`：sing-box 控制接口。
- `state/sakura-outbounds.json`：节点密码和出站配置。
- `config/settings.local.json`：`DomesticUpstream`、`SubscriptionUrl` 等本机配置。

这些文件只保存在本机，不进入版本库，也不应出现在日志、截图或公开 Issue 中。
