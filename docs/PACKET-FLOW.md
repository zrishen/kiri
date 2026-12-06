# 普通应用流量路径

本文描述 **Kiri（雾径）** 单网关 TUN 架构下，普通应用（浏览器、VS Code、系统更新等）的 IP 包路径。文中的 `sakura-region-jp` / `sakura-041` 仅为运行时示例。

## 路径

```text
应用（浏览器、VS Code、系统更新等）
        │  目标 IP
        ▼
Windows 内核
  路由表：公网 IPv4 → 接口 tun
  tun 虚拟网卡：本机地址 172.31.255.1/30
        │
        ▼
sing-box 进程（内置于 Kiri）
  tun 对端地址 172.31.255.2（虚拟）
  tun-in：读取 TUN 里的包
        │
        ├─ DirectDomains / 私有地址 / 局域网 → direct
        ├─ ForeignDomains → sakura 选择器 → 国外节点
        └─ 其余 → domestic（DomesticUpstream，国内 VPS；未配置时直连）
        │
        ▼
物理网卡（如 WLAN / 以太网）→ 默认网关 → Internet / 内网
```

路由有三类结果：直连、国外节点、国内 VPS。`DirectDomains` 走 `direct`；`ForeignDomains` 走 `sakura`；未命中的域名走 `domestic`（未配置 `DomesticUpstream` 时直连）。`DirectDomains` 默认使用物理网卡的 IPv4 DNS（缺失时退回 `china-dns`）；`ForeignDomains` 的 DNS 经 `sakura` 走 `remote-dns`。

默认模式是 `Rule`。在 Kiri 控制台切换为「全部直连」会把控制器切到 `Direct`：TUN 保持运行，但所有普通流量均直连；切回「规则分流」恢复 `Rule`。`Direct` 模式覆盖两个名单。

> 路由表里这条路由的“下一跳”写的是 `172.31.255.2`，它只是 TUN 对端虚拟地址，用来让 Windows 选中 `tun` 接口；包的目标 IP 不会变成 `172.31.255.2`。

## 为什么中间要经过 tun 接口

`tun` 不是额外的物理网络跳，而是 Windows 内核和 `sing-box` 之间的交接点。应用按目标 IP 发送数据包；Windows 按路由表把包写入 `tun` 虚拟网卡，`sing-box` 再从 TUN 设备里读取。

```text
Windows 内核侧                         sing-box 侧
tun 172.31.255.1/30  ←──── TUN ────→  172.31.255.2
```

只有应用显式配置了 `127.0.0.1:8799`（或 `127.0.0.1:12550`）时，才会直接连接本地 TCP 代理端口；TUN 模式使未配置代理的应用也能透明遵循统一分流规则。

## 分步说明

| 步骤 | 发生什么 |
|---|---|
| 1. 应用发包 | 应用只按目标 IP 发送，不感知 TUN 或代理 |
| 2. Windows 内核选路 | 最长前缀匹配；公网 IPv4 选中 `tun` 接口 |
| 3. TUN 交接 | 包被写入 `tun` 设备，由本机 `sing-box` 的 `tun-in` 读取 |
| 4. 规则匹配 | `DirectDomains` 直连，`ForeignDomains` 走 `sakura`，其余走 `domestic`（或直连） |
| 5. 出站绑定 | 出站绑定物理网卡；节点与国内 VPS 的外层连接不会再次进入 TUN |
| 6. 物理出口 | 直连流量经物理默认网关到目标；代理流量先连所选节点，再访问目标 |
| 7. 回程 | 沿原路返回：Internet/节点 → 物理网卡 → `sing-box` → `tun` → 应用 |

## 路由表补充

`tun` 的 IPv4 路由是 `sing-box` 写入的拆分路由（如 `0.0.0.0/5`、`128.0.0.0/1`），比物理默认路由更具体，因此公网 IPv4 优先进入 TUN。私有地址、局域网地址及 `lan` / `local` / `arpa` 由 `sing-box` 规则直连；`127.0.0.0/8` 与 `::1/128` 被 TUN 排除，保留回环路由。

## 相关状态

- `http://127.0.0.1:8799/__status`：`service=kiri`、`mode=Rule|Direct`、`region`、`node`、`direct_domains`、`foreign_domains`
- `state/mode.json`：当前实时节点和订阅状态
- `state/sakura-health.json`：最近一次节点健康检查
