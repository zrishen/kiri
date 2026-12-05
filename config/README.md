# config 目录

这个目录里只有 **`settings.local.json` 需要你手动编辑**，其余文件要么是默认值，要么是生成物。

| 文件 | 是否手改 | 说明 |
|---|---|---|
| `settings.local.json` | **是** | 本机常驻配置：`DirectDomains`、`ForeignDomains`、`DomesticUpstream`、`SubscriptionUrl`、物理网卡等。已被 `.gitignore` 忽略。 |
| `settings.json` | 否 | 仓库跟踪的公共默认值。不要在里写域名白名单、密钥或本机路径。 |
| `config.json` | 否 | `scripts/Generate-Config.ps1` 生成的 sing-box 运行配置，供核心启动使用。 |

自动回滚备份在 `work/rollback/config.json.previous`，不在本目录。

## 三路分流

```text
DirectDomains  -> direct（物理网卡直连）
ForeignDomains -> sakura（订阅提供的国外节点）
其余域名        -> domestic（DomesticUpstream，国内 VPS 兜底）
```

- `DirectDomains` 和 `ForeignDomains` 都是域名后缀列表，`example.com` 会匹配它的子域名。
- `SubscriptionUrl` 保存订阅地址，兼容 Trojan 订阅，不限于 Sakura；由 `scripts\Import-SakuraSubscription.ps1` 写入，不要提交或公开。
- 直连域名默认使用物理网卡的 IPv4 DNS；网卡没有可用 DNS 时使用 `china-dns`。
- `DomesticUpstream` 是必需的单条出站对象，不能是 selector 或 urltest。
- 私有地址、`lan`、`local`、`arpa` 始终直连。
- `Direct` 模式（`Disable-Proxy.bat`）覆盖两个名单，全部直连。

`PhysicalInterface` 和 `PythonPath` 是 `Initialize-Project.ps1` 写入的机器参数，平时不需要改。删掉后会退回自动探测：`PhysicalInterface` 在 TUN 正在运行时可能探测到 `tun`，`PythonPath` 在计划任务里可能找不到 Python 3.14，因此建议保留。

## 配置合并顺序

```text
settings.json（默认值）
        ↓ 覆盖
settings.local.json（本机值，优先）
        ↓ 生成
config/config.json（sing-box 实际加载）
```

## 为什么没有 `.env`

`.env` 适合扁平的 `KEY=VALUE`，而这里的配置包含数组和嵌套对象，例如：

```json
"DomesticUpstream": {
  "type": "vless",
  "server": "203.0.113.10",
  "server_port": 443,
  "tls": { "reality": { "public_key": "...", "short_id": "..." } }
}
```

这种结构放进 `.env` 只能写成 JSON 字符串，反而更难维护。`settings.local.json` 就是本项目的 `.env`：本地文件、被 `.gitignore` 忽略、保存敏感值。`.gitignore` 里的 `.env` 只是防止误提交，当前代码不读取它。

## 修改后如何生效

1. 编辑 `settings.local.json`
2. 运行 `.\scripts\Generate-Config.ps1`
3. 重启服务（完整重启会短暂中断连接）
