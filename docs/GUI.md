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

# 打包单文件便携版：work/release/Kiri-Portable-<version>.exe
npm run pack:exe
```

- 图标由 `tools/build-icon.mjs` 生成 `assets/kiri.png` 与 `assets/kiri.ico`（内置于 `npm run build`）。
- 数据根目录自动解析顺序：`--root` 参数 > 向上查找含 `config/settings.json` 的目录（优先兼容便携 exe 所在目录） > `%LOCALAPPDATA%\kiri\root.txt`（兼容旧版 `%LOCALAPPDATA%\local-gateway-gui\root.txt`） > 自动初始化独立数据目录。

## 权限模型与后台服务模式

程序以 `asInvoker` 启动，查看状态和大部分日常操作无需 UAC。为了达到与 SakuraCat / Clash Verge 一致的免提权体验，Kiri 提供**后台服务模式（`KiriHelper`）**：

- **一次授权、长期免提权**：在未提权且未运行后台服务时，首次执行需要提权的操作会弹一次 UAC，自动注册开机登录高权限任务 `KiriHelper`（无黑框运行 `Kiri.exe --helper --root <root>`）并立即启动；后台通过受 256 位随机令牌保护（`state/helper-secret.txt`）的本机回环 HTTP 通道接收受控白名单指令。
- **自动解锁**：只要 `KiriHelper` 在运行，普通权限打开 `Kiri.exe` 时控制台打开即自动启动网关，开机自启与规则「保存并应用」均直接可用，无需再弹 UAC。
- **单次提权备用**：如不希望安装常驻后台服务，也可以管理员权限直接启动 `Kiri.exe` 完成单次原地提权（便携版会自动重新拉起外部 `PORTABLE_EXECUTABLE_FILE` 并等待旧 PID 退出）。

普通权限下可直接执行：

- 代理模式切换（规则 / 直连 / 国内代理 / 海外代理）
- 系统代理开关（仅操作 Kiri 自身设置的 `127.0.0.1:8799`）
- 节点筛选、只读延迟测试、手动固定节点与自动选择设置
- 订阅导入与强制刷新

需要管理员权限或后台服务的操作：

- TUN 模式开关
- 虚拟局域网开启与运行
- 开机自启开关（计划任务 `KiriService`）
- 规则/线路「应用」触发核心重载（开启 TUN 或虚拟局域网时）

网关随控制台启动：打开控制台自动启动；点击窗口关闭按钮只隐藏到系统托盘，网关继续运行；托盘右键菜单提供「打开主界面」「系统代理」「虚拟局域网」「代理模式」快捷控制以及「退出 Kiri」（退出时停止服务、断开 TUN 与虚拟局域网并清理 Kiri 设置的系统代理）。

## 三个功能页面

1. **系统代理**：顶部常驻四段式代理模式热切换（规则 / 直连 / 国内代理 / 海外代理）以及「系统代理」与「TUN 模式」两个独立开关；页内按 **节点**、**分流规则**、**线路配置** 三个二级标签组织：
   - **节点**：地区下拉与搜索框组合筛选、只读批量延迟探测与排序、点击行切换并支持撤销、自动选线与手动固定切换。
   - **分流规则**：编辑直连 / 国内代理 / 海外代理三路域名后缀列表，选择未命中兜底路由（直连 / 国内代理 / 海外代理 / GeoIP），支持导入导出与防抖自动保存应用。
   - **线路配置**：管理海外订阅（导入、刷新、流量摘要）与国内代理（表单/JSON 编辑、连通性测试、已配置时默认折叠），并提供「国外节点经国内代理拨号」开关。
2. **虚拟局域网**：顶部常驻总开关、连接状态、本机虚拟 IP（支持一键复制）、传输方式标识与连通性测试；首屏直接展示在线设备列表（IP、名称、直连/P2P/中转跳数、延迟及一键复制）；底部「连接参数」在已配置密钥后默认折叠，支持 **直连（EasyTier）**（含可选「允许 P2P 直连」开关，失败自动回落服务器中转）与 **中转（VLESS）**（复用国内代理独立进程中转，不依赖海外订阅）两种传输方式。
3. **设置**：集中管理开机自启、应用内软件更新检查与安装进度，以及应用版本与许可证信息。

侧栏底部独立展示「系统代理」与「虚拟局域网」两条可点击状态行。

## 后台与自启的形态适配

`src/core/service-control.ts` 区分两类启动方式：

- **网关守护进程（`getSupervisorLaunchSpec()`）**：解压目录版与开发态直接以 `ELECTRON_RUN_AS_NODE=1` 拉起 `supervisor.js`，仅占轻量 Node 内存；单文件便携版通过永久的便携 `Kiri-Portable-<version>.exe --supervisor --root <root>` 启动，避免便携版退出后清理 `%TEMP%` 导致后台进程路径失效。
- **开机自启（`getGuiLaunchSpec()`）**：计划任务 `KiriService` 在登录时以 `--hidden` 静默拉起控制台（便携版为 `Kiri-Portable-<version>.exe --root <root> --hidden`），驻留托盘不弹窗，网关随后由窗口自动启动；手动启动或更新后重启不传 `--hidden`，会显示主窗口。关闭窗口后隐藏到托盘，网关保持运行。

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
- 点击主窗口关闭按钮会隐藏到系统托盘，网关继续运行；托盘菜单提供「打开主界面」「系统代理」「虚拟局域网」「代理模式」快捷切换与「退出 Kiri」，只有退出才会停止网关。
