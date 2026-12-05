# 普通应用流量路径

本文描述当前单网关 TUN 架构下，普通应用（浏览器、VS Code、系统更新等）的 IP 包路径。当前节点会随健康检查或手动切换变化，文中的 `sakura-region-jp` / `sakura-041` 只是运行时示例。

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
sing-box 进程
  tun 对端地址 172.31.255.2（虚拟）
  tun-in：读取 TUN 里的包
        │
        ├─ DirectDomains / 私有地址 / 局域网 → direct
        ├─ ForeignDomains → sakura 选择器 → 国外节点
        └─ 其余 → domestic（DomesticUpstream，国内 VPS）
        │
        ▼
以太网 3（绑定物理网卡）→ 10.152.0.1 → Internet / 内网
```

路由有三类结果：直连、国外 VPS、国内 VPS。`DirectDomains` 走 `direct`；`ForeignDomains` 走 `sakura`；未命中的域名走 `domestic`。`DirectDomains` 默认使用物理网卡的 DNS；网卡没有可用 DNS 时使用 `china-dns`；`ForeignDomains` 的 DNS 走经 `sakura` 的 `remote-dns`。

默认模式是 `Rule`。运行 `.\scripts\Disable-Proxy.bat` 会把控制接口切到 `Direct`：TUN 仍然保持运行，但所有普通流量都直连；运行 `.\scripts\Enable-Proxy.bat` 恢复 `Rule`。`Direct` 模式覆盖两个名单。

> 路由表里这条路由的“下一跳”写的是 `172.31.255.2`，它只是 TUN 对端地址，用来让 Windows 选中 `tun` 接口；包的目标 IP 不会变成 `172.31.255.2`，也不是“把包发给 .2 这台服务器”。

## 为什么中间要经过 tun 接口

`tun` 不是额外的物理网络跳，而是 Windows 内核和 sing-box 之间的交接点。应用只负责把 IP 包发给目标地址；Windows 按路由表把包写入 `tun` 虚拟网卡，sing-box 再从 TUN 设备里读取。没有这个接口，Windows 无法把任意应用的 IP 包交给用户态的 sing-box 进程。

`tun` 和 `tun-in` 是同一块 TUN 的两侧：`tun` 是 Windows 内核里的虚拟网卡，`tun-in` 是 sing-box 进程里读取这块网卡的入口。sing-box 启动时创建 `tun`，随后从它里面读包；这不是“tun 又把包转发给 sing-box”的第二次网络转发。可以把它理解成：程序创建了一个管道，Windows 把包写进管道，程序再从管道另一端读取。

```text
Windows 内核侧                         sing-box 侧
tun 172.31.255.1/30  ←──── TUN ────→  172.31.255.2
```

严格说 `.2` 不是 sing-box 进程自己的 IP，而是 TUN 另一端的虚拟地址；用“Windows 侧 `.1`，sing-box 侧 `.2`”来理解是可以的。

只有应用显式配置了 `127.0.0.1:12550` 或 `127.0.0.1:8799` 时，才是“应用直接连接 sing-box 的本地 TCP 端口”的代理路径；TUN 模式是让没有配置代理的应用也能被接管。

## 分步说明

| 步骤 | 发生什么 |
|---|---|
| 1. 应用发包 | 应用只按目标 IP 发送，不感知 TUN 或代理 |
| 2. Windows 内核选路 | 最长前缀匹配；公网 IPv4 选中 `tun` 接口 |
| 3. TUN 交接 | 包被写入 `tun` 设备，由同一台机器上的 sing-box `tun-in` 读取；不是网络跳 |
| 4. 规则匹配 | `DirectDomains` 直连，`ForeignDomains` 走 `sakura`，其余走 `domestic` |
| 5. 出站绑定 | 出站绑定 `以太网 3`；节点/国内 VPS 连接不会再次进入 TUN |
| 6. 物理出口 | 直连流量经 `10.152.0.1` 到目标；代理流量先连接所选节点，再由节点访问 Internet |
| 7. 回程 | 沿原路返回：Internet/节点 → 以太网 3 → sing-box → tun → 应用 |

## 分流结果

直连：

- `DirectDomains` 中的域名后缀走 `direct`；默认使用物理网卡 DNS。
- 私有地址、局域网地址以及 `lan`、`local`、`arpa` 也属于直连。

国外 VPS：

- `ForeignDomains` 中的域名后缀进入 `sakura` 选择器，按 `地区组 → 节点 → Trojan` 出站。
- 当前节点只是运行时示例，健康检查或手动切换后会变；以 `state/mode.json` 或 `/__status` 为准。

国内 VPS：

- 未命中两个名单的流量进入 `domestic`，即 `config/settings.local.json` 的 `DomesticUpstream`。

## 路由表补充

`tun` 的 IPv4 路由不是一条 `0.0.0.0/0`，而是 sing-box 写入的拆分路由（如 `0.0.0.0/5`、`128.0.0.0/1`）。这些路由比物理默认路由更具体，所以公网 IPv4 会优先进入 TUN。私有地址通常也进入 TUN，再由 sing-box 的 `ip_is_private` 走直连；物理网卡、ZeroTier、WSL 等更具体的本地路由仍保留。`127.0.0.0/8` 和 `::1/128` 被 TUN 排除，保留回环路由。这些 TUN 路由的下一跳字段是 `172.31.255.2`，但它只是 TUN 对端地址，不是包的目标地址。

## 相关状态

- `/__status`：`mode=Rule`、`foreign=subscription`、`region`、`node`、`direct_domains`、`foreign_domains`
- `state/mode.json`：当前实时节点和订阅状态
- `state/sakura-health.json`：最近一次节点健康检查
