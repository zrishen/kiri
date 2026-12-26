# 架构

**Kiri（可狸）** 是一个纯 Electron + TypeScript 实现的本地 Windows 代理网关、分流控制台与虚拟局域网管理工具：内置 `sing-box` 提供三路分流，内置 `EasyTier` 提供直连（含可选 P2P）与 VLESS 中转两种虚拟局域网传输，支持网关 TUN 与免管理员 Windows 系统代理两种独立入口，不依赖外部 Python、.NET 或 SakuraCat 应用。

## 数据流

```text
应用
├─ 系统路由 → tun TUN → sing-box
│                 ├─ DirectDomains / 私有地址 / 局域网 → direct
│                 ├─ ForeignDomains → sakura 国外节点
│                 └─ 其余流量 → domestic（国内 VPS，未配置时直连）
└─ 显式 HTTP/SOCKS 代理 127.0.0.1:8799
   └─ HTTP / CONNECT / SOCKS5 → 127.0.0.1:12550 → sing-box
```

`8799` 提供本地 HTTP/SOCKS 代理入口（可配合可选 Windows 系统代理免管理员使用）以及 `/__health`、`/__status` 查询；开启 TUN 模式后普通应用流量由 TUN 透明接管。分步说明见 [PACKET-FLOW.md](PACKET-FLOW.md)。

## 主要组件

| 路径 | 职责 |
|---|---|
| `src/main/index.ts` | Electron 主进程：窗口生命周期（打开即启动、关闭隐藏到托盘、动态托盘快捷菜单、托盘退出即停止）、IPC 串行调度、`--snapshot` / `--supervisor` / `--helper` 入口 |
| `src/main/preload.ts` | 安全上下文桥接（`contextIsolation: true`、`sandbox: true`） |
| `src/renderer/App.tsx` | React 19 三页控制台界面（系统代理含节点/分流规则/线路配置、虚拟局域网、设置） |
| `src/core/supervisor.ts` | 常驻守护进程：单实例锁、TUN 冲突监测、sing-box 与网关进程监督、配置定期刷新 |
| `src/core/gateway-worker.ts` | 独立 `8799` 网关工作进程入口（加载 `gateway-server`、`status-monitor` 与 `latency-selector`） |
| `src/core/gateway-server.ts` | 单端口 TCP 分流器：本地 `/__health` / `/__status` 与 HTTP/CONNECT/SOCKS5 透明转发 |
| `src/core/status-monitor.ts` | 订阅、当前节点、国外上游和实时模式写入 `state/mode.json` |
| `src/core/config-generator.ts` | 生成 `config/config.json`（含规范化、自动回滚备份与 `sing-box check` 校验） |
| `src/core/subscription.ts` | 订阅抓取（含 gzip 解压与大小上限）、Trojan 解析、地区分组与流量头解析 |
| `src/core/endpoint-catalog.ts` | 入口 IP 发现、TCP/TLS 探测、前 3 健康入口选择与历史清理 |
| `src/core/route-policy.ts` | 节点评分、切换迟滞与恢复退避 |
| `src/core/latency-selector.ts` | 国外节点测速、定向恢复、两轮观察与回滚验证 |
| `src/core/isolated-probes.ts` | 无 TUN 临时核心回环隔离测速与残留进程清理 |
| `src/core/core-refresh.ts` | 路由恢复失败后的配置安全重载决策 |
| `src/core/service-control.ts` | 面向控制台的状态快照采集、启停/重启控制、计划任务自启与规则保存 |
| `src/core/settings.ts` | 数据目录定位、三层配置合并与内置 `sing-box.exe` 解析 |

## 进程分离模型

Kiri 复用自身的 `Kiri.exe`（便携版为 `Kiri-Portable-<version>.exe`；通过 `ELECTRON_RUN_AS_NODE=1` 运行纯 Node，或在便携单文件形态下通过 `--supervisor` 入口运行），将控制面与数据面拆分为三个进程：

1. **桌面控制台（Electron UI）**：打开控制台即拉起守护进程；关闭窗口隐藏到托盘，网关继续运行，从托盘退出才停止网关。开机自启在登录后静默驻留托盘，不弹出主窗口；手动启动或更新重启后显示主窗口。
2. **守护进程（`supervisor.js`）**：管理员权限常驻，监督 `sing-box.exe`（持有 `tun` 网卡）与 `gateway-worker.js`。
3. **网关工作进程（`gateway-worker.js`）**：唯一监听 `127.0.0.1:8799` 的进程，把 HTTP、CONNECT 和 SOCKS5 原样转发到 `127.0.0.1:12550`（sing-box mixed 入站）；异常退出后约 500 ms 由守护进程自动拉起。

控制台不再提供启停/重启按钮。维护时可直接向 `state/gateway-restart.request` 写入请求，由守护进程只重启 `gateway-worker.js`，sing-box 核心和 TUN 保持运行；需要完整重启时从托盘退出并重新打开控制台，或在规则页执行「保存并应用」，后者会在同一流程内连续完成停止与启动，并把结果写入 `state/service-restart.json`。

## 配置层次

1. `DEFAULT_SETTINGS` + `config/settings.json`：可公开的默认值。
2. `config/settings.local.json`：当前机器的覆盖值，位于 `.gitignore`，受用户 ACL 保护。
3. `config/config.json`：由 `config-generator.ts` 自动生成，包含本机控制口令，不提交。
4. `state/`：订阅解析结果、节点凭据、入口历史、运行状态和密钥，不提交。

## 三路分流

`src/core/config-generator.ts` 按顺序生成路由规则：

1. `clash_mode=Direct`：全部直连。
2. `DirectDomains`：`direct` 出站，绑定物理网卡。
3. `ForeignDomains`：`sakura` 选择器。
4. `ip_is_private`、`lan`、`local`、`arpa`：`direct`。
5. 其余：`domestic`（配置了 `DomesticUpstream` 时）或 `direct`。

`DirectDomains` 和 `ForeignDomains` 是域名后缀列表，`example.com` 匹配其子域名。直连域名默认使用物理网卡的 IPv4 DNS（缺失时退回 `china-dns`）；`ForeignDomains` 的 DNS 经 `sakura` 走 `remote-dns`；其余使用 `china-dns`。

## TUN、系统代理与虚拟局域网

- 网关支持两种独立入口：TUN 模式（接口名 `tun`，地址 `172.31.255.1/30` 与 `fdfe:dcba:9876::1/120`，全机透明接管）和可选 Windows 系统代理（免管理员接管浏览器，仅操作 Kiri 自身设置的 `127.0.0.1:8799`，绝不覆盖或清除其他代理软件的系统代理，退出时自动清理）。
- 默认模式为 `Rule`；支持在界面与托盘中热切换 `Rule` / `Direct` / `Domestic` / `Foreign` 四种模式。
- 如果检测到其他正在运行的 TUN（例如 `Meta`、`tun0` 或 `sing-tun`），开启 TUN 时守护进程会安全避让并进入 `blocked` 状态，避免与宿主代理冲突。
- 虚拟局域网内置 `EasyTier`，支持 **直连（EasyTier）**（默认经服务器中转，可选开启 P2P 直连，失败自动回落中转）与 **中转（VLESS）**（通过独立 `lan-relay` sing-box 进程复用 `DomesticUpstream`，不依赖海外订阅或主核心）。

## 节点与入口选择

节点选择分为手动和自动，状态保存在 `state/node-selection.json`：

- 订阅中的节点先组成 `sakura → 地区组 → 节点`。若节点有多个健康入口，节点本身会变成入口级 `urltest`（最多 3 个健康入口）。
- 自动模式在启动时和每 60 分钟执行一次完整测速优选；运行期间每 5 分钟执行健康检查，仅 `healthy` 保持当前节点，`low`、`blocked` 或断流时触发定向恢复与切换。
- 完整测速使用 `isolated-probes.ts` 启动临时无 TUN 核心隔离测速，不改变主路由；切入主路由后经历两轮健康观察与回滚保护。
- 入口目录默认每 60 分钟刷新 DNS 与 TCP/TLS 探测，新配置仅暂存，由 `core-refresh.ts` 在安全时机决定是否重载。

## 凭据边界

- `state/controller-secret.txt`：sing-box 控制接口密钥。
- `state/sakura-outbounds.json`：节点密码与出站配置。
- `config/settings.local.json`：`DomesticUpstream`、`SubscriptionUrl` 等本机配置。

这些文件仅保存在本机，不进入版本库，日志输出均经过 `src/shared/sanitize.ts` 脱敏。
