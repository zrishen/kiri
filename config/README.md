# config 目录

这个目录里只有 **`settings.local.json` 需要你手动编辑**（或通过 Kiri 桌面控制台自动写入），其余文件要么是默认值，要么是生成物。

| 文件 | 是否手改 | 说明 |
|---|---|---|
| `settings.local.json` | **是** | 本机常驻配置：`DirectDomains`、`ForeignDomains`、`DomesticUpstream`、`SubscriptionUrl`、物理网卡等。已被 `.gitignore` 忽略。 |
| `settings.json` | 否 | 仓库跟踪的公共默认值。不要在里写域名白名单、密钥或本机路径。 |
| `config.json` | 否 | `src/core/config-generator.ts` 自动生成的 sing-box 运行配置，供核心启动使用。 |

自动回滚备份位于 `work/rollback/config.json.previous`，不在本目录。

## 三路分流

```text
DirectDomains  -> direct（物理网卡直连）
ForeignDomains -> sakura（订阅提供的国外节点）
其余域名        -> domestic（DomesticUpstream，国内 VPS 兜底；未配置时直连）
```

- `DirectDomains` 和 `ForeignDomains` 都是域名后缀列表，`example.com` 会匹配它的子域名。
- `SubscriptionUrl` 保存订阅地址，兼容 Trojan 订阅，不限于 Sakura；可通过 Kiri 控制台「订阅」页导入写入，不要提交或公开。
- 直连域名默认使用物理网卡的 IPv4 DNS；网卡没有可用 DNS 时使用 `china-dns`。
- `DomesticUpstream` 是单条出站对象，不能是 `selector` 或 `urltest`。
- 私有地址、`lan`、`local`、`arpa` 始终直连。
- `Direct` 模式（控制台切换「全部直连」）覆盖两个名单，全部直连。

`PhysicalInterface` 为本机物理网卡名。留空时程序会自动探测默认路由对应的物理网卡；如果希望在 TUN 运行时也保持固定，可在 `settings.local.json` 中显式指定。

## 配置合并顺序

```text
DEFAULT_SETTINGS（代码内置兜底）
        ↓ 覆盖
settings.json（公共默认值）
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

这种结构放进 `.env` 只能写成 JSON 字符串，反而更难维护。`settings.local.json` 就是本项目的本机配置文件：本地保存、被 `.gitignore` 忽略、受当前用户 ACL 保护。

## 修改后如何生效

- 在 Kiri 控制台「规则」页修改后，点击「保存并应用」会自动写入 `settings.local.json` 并执行完整重启（重新生成 `config/config.json` 并加载）。
- 手工编辑 `settings.local.json` 后，从托盘退出并重新打开控制台（或在规则页执行「保存并应用」）即可重新生成配置并生效（会短暂中断现有连接）。
