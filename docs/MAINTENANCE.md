# 维护指南

本文档覆盖 **Kiri（可狸）** 的日常维护、配置刷新、日志排查、回滚恢复与测试复验。需要启动/停止 TUN 或注册开机自启时请使用管理员权限。

## 源码环境初始化与构建

```powershell
npm install
npm run install:core    # 按 bin/source.json 下载并校验 sing-box.exe
npm run build           # 生成图标、编译主进程/核心与 React 渲染层
npm test                # 运行全套 Vitest 单元测试
npm run pack:dir        # 打包解压目录版：work/release/win-unpacked/Kiri.exe
npm run pack:exe        # 打包便携单文件版：work/release/Kiri-Portable-<version>.exe
```

## 发布新版本

1. 更新 `package.json` 版本号并提交 `chore: 发布 vX.Y.Z`，随后创建并推送 tag `vX.Y.Z`。
2. GitHub Actions 会运行构建、类型检查与单元测试，打包 NSIS 安装包和单文件便携版并上传到 Release。
3. 发布完成后，workflow 调用 `tools/release-notes.mjs`，按上一个版本 tag 到当前 tag 的提交自动生成 Release 正文并更新标题；提交信息使用 conventional 前缀（`feat`、`fix`、`perf` 等）即可自动归类，`chore: 发布 vX.Y.Z` 等版本提交会被过滤。
4. Release 页面上的 `Source code (zip/tar.gz)` 由 GitHub 为每个 tag 自动生成，无法通过 Release 或 API 单独删除；项目只上传安装包、便携版、`latest.yml` 与 `.blockmap`。

## 服务生命周期与重启边界

- **控制台生命周期**：打开控制台即自动启动网关；点击窗口关闭按钮只隐藏到系统托盘，网关保持运行；从托盘菜单「退出 Kiri」才停止服务、断开 TUN 并清理 Kiri 设置的系统代理。开机自启在登录后静默驻留托盘，不弹出主窗口；手动启动或更新重启后显示主窗口。
- **仅重启网关（不中断 TUN）**：控制台已不提供按钮；需要时直接向 `state/gateway-restart.request` 写入请求，由常驻守护进程（`dist/core/supervisor.js`）重启 `gateway-worker.js` 并等待新 PID 与 `8799` 就绪，结果记录至 `state/gateway-restart.json`。`sing-box` 核心与 TUN 保持运行。
- **完整重启（含 TUN）**：涉及 `config/settings.local.json` 规则修改、`supervisor.ts`、TUN 或系统路由变更时，从托盘退出并重新打开控制台，或在规则页执行「保存并应用」；后者在同一流程内连续完成停止与启动，等待 `8799`、`12540` 与 `Phase=running`，结果记录至 `state/service-restart.json`。
- **手动停止守护进程**：向 `state/service.stop` 写入任意内容，守护进程会在 1 秒内优雅停止 `gateway-worker.js` 与 `sing-box.exe`、刷新系统 DNS 缓存并更新 `state/status.json` 为 `Phase=stopped`。

## 订阅、节点与入口目录

- **订阅更新**：通过控制台「订阅」页导入或强制刷新，由 `src/core/subscription.ts` 执行（支持 `gzip` 解压与 8 MiB 上限校验），产物写入 `state/sakura-outbounds.json` 与 `state/sakura-subscription.json`。刷新失败时会保留原有可用节点与计数。
- **节点选择模式**：状态保存在 `state/node-selection.json`，支持手动固定（`manual`）与自动选择（`auto`，范围为地区池 `regions` 或全部地区 `all`）。
- **自动模式节奏**：启动时与每 60 分钟执行完整测速优选；当前节点每 5 分钟执行健康检查，仅 `healthy` 保持不变，`low`、`blocked` 或断流时触发定向恢复与切换。恢复失败按 `60 / 120 / 300 / 600 / 1200 / 1800` 秒指数退避，切换后在两轮观察无改善时执行回滚验证。
- **入口目录**：`state/sakura-endpoints.json` 记录各节点域名解析得到的入口 IP 及 TCP/TLS 探测历史；运行时每个节点最多取前 3 个健康入口生成入口级 `urltest`；成功入口保留 30 天、失败入口与墓碑保留 7 天、每域名最多保留 24 条。
- **安全配置重载**：`supervisor.ts` 定期刷新订阅与入口目录并生成新配置，但不会立即中断健康的 `sing-box`；仅当 `src/core/core-refresh.ts` 判定 15 分钟内存在新鲜故障健康记录且无待观察切换时才触发核心重载。

## 日志与状态文件

| 文件 | 内容 |
|---|---|
| `state/status.json` | 服务 `Phase`（`running` / `blocked` / `recovering` / `stopped`）、守护/核心/网关 PID |
| `state/mode.json` | 当前代理模式（`Rule` / `Direct`）、实时节点、订阅状态与分流统计 |
| `state/gateway.json` | 当前 `8799` 网关工作进程 PID 与版本 |
| `state/sakura-selection.json` | 最近一次选线或手动固定结果 |
| `state/sakura-health.json` | 最近健康检查结果、退避与待观察切换状态 |
| `state/gateway-restart.json` | 最近一次「仅重启网关」结果 |
| `state/service-restart.json` | 最近一次「完整重启（含 TUN）」结果 |
| `logs/service.log` | 守护进程生命周期日志（超 1 MiB 自动轮转） |
| `logs/gateway.log` | 网关工作进程启动与绑定日志 |
| `logs/gui.log` | 控制台操作日志（已脱敏，不含 URL 与密钥） |
| `logs/sing-box.log` | `sing-box` 内核日志 |

请勿公开日志或 `state/` 文件。

## 故障恢复与回滚

1. `config-generator.ts` 在覆盖 `config/config.json` 前会先写入暂存文件、规范化 JSON 并调用 `sing-box check` 校验，校验通过后先把旧配置备份至 `work/rollback/config.json.previous` 再原子替换；校验失败保留旧配置不变。
2. 如需回滚，停止服务后从 `work/rollback/config.json.previous` 或本地备份恢复 `config/settings.local.json`，再重新启动服务。
3. 若状态显示 `Phase=blocked`，检查是否有其他代理软件开启了 TUN（如 `Meta`、`tun0`），关闭冲突 TUN 后服务会自动恢复。

## 单元测试与影子验证

```powershell
# 全套 Vitest 单元测试（使用本地 mock，不触碰系统网络或生产文件）
npm test

# 静态类型检查
npx tsc --noEmit
```

影子环境手工验证请始终使用 `work/temp/` 下的独立 `--root` 目录及非生产端口（如 `58799/52550/52540/52553`），测试完成后停止影子进程并清理 `work/temp/`。
