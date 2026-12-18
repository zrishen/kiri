# 验证说明

本文件只保留可公开复述的验证范围；具体入口 IP、直连域名、内网地址和本机日志不在公开仓库中保留。

## 已验证能力

| 领域 | 验证内容 |
|---|---|
| 单端口本地代理 | `127.0.0.1:8799`（及影子端口）HTTP、HTTPS `CONNECT`、SOCKS5 转发、`/__health`、`/__status`、HEAD、400/404/405/413/502 异常路径 |
| 订阅解析与压缩 | 明文/Base64/gzip HTTP 订阅拉取、节点去重、倍消耗与信息节点过滤、地区分组、`Subscription-Userinfo` 与 `Content-Disposition` 解析、失败保留旧节点 |
| 路由与配置生成 | 域名列表校验脱敏、入口历史淘汰与前 3 入口 `urltest` 渲染、三路分流 `sing-box` 配置生成 |
| 选线与重载策略 | 健康评分、迟滞切换、两轮观察、指数退避与安全重载判定 |
| 独立打包与影子验证 | `win-unpacked/Kiri.exe` 与单文件便携版 `Kiri-Portable-<version>.exe` 内置 `sing-box.exe`、`--snapshot` 离线只读快照、宿主冲突 TUN（如 `Meta`）识别、`ELECTRON_RUN_AS_NODE=1` 拉起打包内 `gateway-worker.js` 与 `resolveSingBoxBinary` |
| 分发形态适配 | 解压目录版（`ELECTRON_RUN_AS_NODE=1`）与单文件便携版（`PORTABLE_EXECUTABLE_FILE` + `--supervisor`）守护进程路径解析；自启任务拉起控制台窗口的路径解析 |

## 重要行为

- 节点出站绑定物理网卡，避免代理外层连接回环进入自有 TUN。
- DNS 返回的入口地址必须通过 TCP + TLS 检查后才参与 `urltest` 渲染，每节点最多 3 个健康入口。
- 检测到其他 TUN（如 `Meta`、`tun0`）时，服务进入 `blocked` 状态，不会修改宿主网络或系统代理。
- 自动化与开发验证均在 `work/temp/` 隔离影子目录完成，绝不触碰生产 `state/`、`logs/`、`config/settings.local.json` 或系统网络。

## 限制

- 真实网络质量受服务商线路、跨境拥塞与本地运营商影响；短时间测速不代表持续带宽。
- `DomesticUpstream` 与有效订阅地址需由使用者自行配置。
- 真实提权启动 TUN、系统计划任务注册与真实外网路由切换需由用户在场确认，不在自动化验证中触发。

## 复测命令

```powershell
# 构建与静态类型检查
npm run build
npx tsc --noEmit

# 运行全套 Vitest 单元测试
npm test

# 打包并执行影子只读快照验证
npm run pack:dir
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
.\work\release\win-unpacked\Kiri.exe --root .\work\temp\shadow --snapshot .\work\temp\shadow\snapshot.json
```

需要保留原始证据时请写入已被 `.gitignore` 排除的 `work/`，并在公开前确认不含真实域名、内网地址或凭据。
