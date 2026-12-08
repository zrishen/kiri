# 项目开发规则

## 硬边界

Kiri（可狸）生产是单网关工作进程直接监听 `8799`（`dist/core/gateway-worker.js`），由常驻守护进程（`dist/core/supervisor.js`）监督，重启会短暂中断，不使用双后端或滚动刷新。支持两种独立入口方式：网关 TUN `tun`（全机透明接管，需后台服务或管理员）与可选 Windows 系统代理（免管理员接管浏览器，仅操作 Kiri 自身设置的 `127.0.0.1:8799`，停止服务时自动清理，绝不覆盖或清除其他代理软件的系统代理）；叠加四模式热切换（规则 / 直连 / 国内代理 / 国外代理）。任何修改不得影响：

- 系统代理、TUN、防火墙、DNS、sing-box 和已有生产/宿主代理进程（如 SakuraCat `Meta` TUN）
- 生产 `state/`、`logs/`、`config/config.json`、`config/settings.local.json`
- 已经建立、不能中断的长流

开发可以直接在当前检出进行，但不得启动第二个实例占用 `8799`，不得复用生产 `state/`、`logs/`、`config/config.json` 或 `config/settings.local.json` 做实验，也不得手工修改 PID/运行时状态文件。

生产只用于发布后的健康检查、进程/端口检查、配置一致性检查和最小代表请求，不用于探索或验证新功能。

## 开发与验证

1. 先运行单元测试（`npm run build`、`npx tsc --noEmit`、`npm test`），再启动任何验证进程。
2. 功能、回归、异常路径、性能和兼容性验证必须在影子环境完成：在 `work/temp/` 下构造独立 `--root <影子目录>`、专用非生产端口（如 `58799/52550/52540/52553`）、独立 `state/`、独立日志和测试配置；关闭会修改系统代理、TUN、路由、DNS 或防火墙的模式；不连接生产 sing-box 控制器或 Mixed 入站。
3. 使用 mock/fake upstream 或专用测试凭据；除明确的有界真实探测外，不向真实 AI 上游发送合成或破坏性流量。
4. 至少验证 `/__health`、`/__status` 和本次改动涉及的端点；覆盖非法输入、超大请求头/请求体、压缩/解压、超时、断连、上游 502 错误和路由降级。
5. 分开判断本地行为与真实网络/上游行为；端口正在监听不等于路由、进程监督或数据完整性正常。
6. 无法安全建立完整影子环境时，不得声称已完成影子验证；应补充静态检查、配置差异检查和专项测试，并明确剩余风险。
7. 不把订阅 URL、密钥、Cookie、Authorization、提示词、请求正文或 `controller-secret.txt` 写入日志、测试夹具或提交。
8. 桌面控制台的自动化验证使用 `Kiri.exe --root <影子目录> --snapshot <输出文件>`（注意清除继承自宿主 IDE 的 `ELECTRON_RUN_AS_NODE` 环境变量），不得在自动化验证中触发生产控制台的启动、停止、重启、切换节点等变更动作；如需验证窗口生命周期，只能使用影子 root、非生产端口并关闭 TUN、系统代理、路由与 DNS 修改，GUI 内的变更操作仍等同生产操作，只能由用户在场执行。

## 构建与发布

- 构建检查与单测：`npm run build`、`npx tsc --noEmit`、`npm test`。
- 打包解压目录版：`npm run pack:dir`（产物 `work/release/win-unpacked/Kiri.exe`）；打包单文件便携版：`npm run pack:exe`（产物 `work/release/Kiri.exe`）。打包不重启服务和 TUN。
- 仅修改网关工作进程逻辑（`src/core/gateway-*.ts`、`status-monitor.ts`、`latency-selector.ts` 等）：控制台已无「仅重启网关」按钮；确有必要时由用户确认后向 `state/gateway-restart.request` 写入请求，守护进程只重启网关工作进程，sing-box 核心和 TUN 保持运行。
- 修改守护进程（`supervisor.ts`）、配置生成（`config-generator.ts`）、TUN 或系统路由：控制台已无「完整重启」按钮；由用户从托盘退出并重新打开控制台完成一次完整停止与启动（会短暂中断连接），规则页「保存并应用」触发的完整重启结果写入 `state/service-restart.json`。
- 执行服务重启前确认没有必须保留的长流；若 AI 会话自身经过生产网关，先说明死锁风险并取得用户确认。
- 替换后验证 `8799`、网关进程、sing-box 核心、健康检查和一次代表性端到端请求；失败立即止损、保留日志并回滚到已确认版本。
- 报告实际验证过的修订、命令、测试结果和未覆盖风险。

## 清理

- 验证通过后停止影子进程，确认影子 PID 已退出且端口不属于生产网关。
- 清理临时 `state/`、`logs/`、测试配置、测试数据库、临时凭据和补丁；保留生产 `state/`、生产日志、回滚版本和观察期证据。
- 清理 `work/temp/` 中本次任务的临时文件。
- 递归删除或移动目录前，必须校验解析后的绝对路径位于明确的目标目录内。
- 报告删除的目录、临时文件和有意保留的回滚材料。

## 临时文件与提交

- `work/` 是唯一本地工作目录：发布产物（`work/release/`）、长期证据、配置备份和工具数据保留；本次任务的临时脚本、测试文件和文档放 `work/temp/`，任务结束清理。`work/` 不提交。
- 提交使用 conventional 前缀（`feat`/`perf`/`fix`/`docs`/`refactor`/`test`/`chore`）和中文 message。
- message head 简洁，一句话说清改动；不使用破折号「——」；不添加 `Co-Authored-By` 等 AI 署名 trailer。
- 不创建分支，直接在 `main` 上修改。

## 安全与约定

- 未经明确授权，不把网关暴露到公网，也不削弱认证。
- 本机覆盖配置和秘密不得进入 Git。
- 仓库保持纯 TypeScript/Node.js（`src/`、`tests/`、`tools/`）；不再引入外部 Python、C# 或独立 PowerShell 业务脚本。
- 可能造成生产停机或中断状态不明流式请求的修改，先报告约束，再决定是否执行。
