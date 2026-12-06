# 桌面控制台

**Kiri（可狸）** 桌面控制台基于 Electron 35 + React 19 + TypeScript 构建，将日常开关、节点测速、订阅管理与分流规则集中到单个 `Kiri.exe` 中，无需外部 Python 或 .NET 运行时。

## 设计与安全边界

- 渲染进程启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，仅通过 `src/main/preload.ts` 暴露的受控 IPC 接口与主进程通信。
- 所有变更操作在主进程串行执行（`runSerialized`），操作期间自动禁用交互并阻止中途退出。
- 不显示、不记录订阅 URL、`controller-secret.txt`、Authorization 或节点凭据；操作日志经 `src/shared/sanitize.ts` 将 URL 和 Bearer token 替换为 `[URL]` / `[REDACTED]`。
- 打包产物通过 `electron-builder.json` 的 `extraResources` 内置 `bin/sing-box.exe` 与默认 `config/settings.json`。

## 构建与运行

```powershell
# 开发编译与运行
npm run build
npm start

# 打包解压目录版（推荐常驻部署）：work/release/win-unpacked/Kiri.exe
npm run pack:dir

# 打包单文件便携版：work/release/Kiri.exe
npm run pack:exe
```

- 图标由 `tools/build-icon.mjs` 生成 `assets/kiri.png` 与 `assets/kiri.ico`（内置于 `npm run build`）。
- 数据根目录自动解析顺序：`--root` 参数 > 向上查找含 `config/settings.json` 的目录（优先兼容便携 exe 所在目录） > `%LOCALAPPDATA%\kiri\root.txt`（兼容旧版 `%LOCALAPPDATA%\local-gateway-gui\root.txt`） > 自动初始化独立数据目录。

## 权限模型与后台服务模式

程序以 `asInvoker` 启动，查看状态和大部分日常操作无需 UAC。为了达到与 SakuraCat / Clash Verge 一致的免提权体验，Kiri 提供**后台服务模式（`KiriHelper`）**：

- **一次授权、长期免提权**：在未提权且未运行后台服务时，顶部提示条提供「安装后台服务（推荐）」。点击后弹一次 UAC 注册开机登录高权限任务 `KiriHelper`（无黑框运行 `Kiri.exe --helper --root <root>`）并立即启动；后台通过受 256 位随机令牌保护（`state/helper-secret.txt`）的本机 Windows Named Pipe（`\\.\pipe\kiri-helper-<hash>`）接收受控白名单指令。
- **自动解锁**：只要 `KiriHelper` 在运行，普通权限打开 `Kiri.exe` 时顶部提示条自动隐藏，概览页、规则页和托盘菜单中的启停服务、完整重启、开机自启与规则「保存并应用」全部直接可用，无需再弹 UAC；概览页还提供一键免 UAC「卸载服务」。
- **单次提权备用**：如不希望安装常驻后台服务，仍可点击顶部「管理员重启」进行单次原地提权（便携版会自动重新拉起外部 `PORTABLE_EXECUTABLE_FILE` 并等待旧 PID 退出）。

普通权限下可直接执行：

- 代理模式切换（规则分流 / 全部直连）
- 节点筛选、只读延迟测试、手动固定节点与自动选择设置
- 订阅导入与强制刷新
- 规则「仅保存」
- 「仅重启网关」（通过请求文件交给常驻守护进程执行）

需要管理员权限的操作（未提权时按钮禁用）：

- 启动 / 停止服务
- 完整重启（含 TUN）
- 启用 / 关闭开机自启（计划任务 `KiriService`，同时兼容识别并停用旧版 `UnifiedSingBox`）
- 规则「保存并应用」

## 四个功能页面

1. **概览**：展示服务阶段、PID、端口探测（`8799` / `12550` / `12540`）、TUN 与系统代理状态；提供服务启停/重启/仅重启网关、四段式代理模式热切换（规则 / 直连 / 国内代理 / 国外代理，托盘菜单同步支持）、独立「TUN 模式」与「系统代理」开关、后台服务模式与开机自启管理。关闭 TUN 模式时，普通权限即可直接启停本地代理并配合系统代理使用。
2. **节点**：地区下拉与搜索框组合筛选下方列表；顶部固定展示当前节点与健康信息；「测试」仅对筛选后的可见节点发起最多 4 并发的只读延迟探测（`GET /proxies/{tag}/delay?url=https://www.gstatic.com/generate_204&timeout=5000`），测试不改变当前节点；点击行直接切换并固定该节点。
3. **订阅**：按卡片展示订阅名称（取自 `Content-Disposition`，缺失时为「主订阅」）、可用节点数、更新时间与流量使用量（取自 `Subscription-Userinfo`），支持强制刷新和导入新订阅 URL，不显示订阅地址原文。
4. **规则**：编辑 `DirectDomains` 与 `ForeignDomains` 域名后缀列表（自动忽略空行与 `#` 注释，去重转小写，拒绝协议/端口/路径/通配符）；支持「仅保存」与「保存并应用」。

## 后台与自启的形态适配

`src/core/service-control.ts` 中的 `getSupervisorLaunchSpec()` 自动区分两种分发形态：

- **解压目录版（`win-unpacked/Kiri.exe`）与开发态**：直接以 `ELECTRON_RUN_AS_NODE=1` 拉起 `supervisor.js`，仅占轻量 Node 内存。
- **单文件便携版（`PORTABLE_EXECUTABLE_FILE`）**：启动服务与开机自启均指向永久的便携 `Kiri.exe --supervisor --root <root>`，避免便携版退出后清理 `%TEMP%` 导致后台进程或计划任务路径失效。

## 影子验证与诊断

```powershell
# 注意：若从 Electron IDE/终端启动，请先清除继承的 ELECTRON_RUN_AS_NODE 环境变量
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# 只读导出状态快照，不弹窗、不修改任何系统或生产状态
.\work\release\win-unpacked\Kiri.exe --root D:\code\kiri\work\temp\shadow --snapshot D:\code\kiri\work\temp\shadow\snapshot.json
```

- `--root <dir>`：绑定独立影子数据目录，隔离 `config/`、`state/`、`logs/`。
- `--snapshot <file>`：无界面采集完整诊断快照并退出，退出码 `0` 表示成功。
- `--instance <name>`：隔离 Electron `userData` 目录，便于与日常实例并存。
- 关闭主窗口默认最小化到系统托盘，双击托盘图标恢复窗口，托盘右键提供快速启停与退出入口。
