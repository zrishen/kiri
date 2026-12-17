# Kiri (可狸)

简体中文 | [English](README.en.md)

**Kiri（可狸）** 是一个在本机运行的 Windows 桌面代理网关与透明 TUN 分流控制台（Electron + TypeScript + 内置 `sing-box`），开箱即用，无外部 Python / .NET 运行时依赖。

## 核心能力

- **双入口独立开关（TUN + 系统代理）**：
  - **TUN 模式**：网关 TUN `tun` 全机透明接管（浏览器、终端、AI 工具、游戏统一分流）；配合后台服务模式可一次授权长期免 UAC。
  - **系统代理**：免管理员接管浏览器等系统代理应用（`127.0.0.1:8799`）；关闭 TUN 后普通权限即可直接启动本地代理，停止服务自动清理 Kiri 自有系统代理，不误伤其他代理软件。
- **四模式毫秒热切换**：支持 **规则**（三路分流：`DirectDomains` 直连、`ForeignDomains` 国外节点、其余走 `DomesticUpstream` 兜底）、**直连**、**国内代理**、**国外代理**，同步切换 DNS 且私有/局域网地址始终直连。
- **私有/局域网始终直连**：`ip_is_private`、`lan`、`local`、`arpa` 永不绕路。
- **单端口本地代理**：`127.0.0.1:8799` 同时支持 HTTP、HTTPS `CONNECT`、SOCKS5 转发以及 `/__health`、`/` `/__status` 状态查询。
- **轻量分离守护**：通过 `Kiri.exe` 内置 Node 运行时（`ELECTRON_RUN_AS_NODE=1` / `--supervisor`）驱动后台常驻守护进程与独立 `8799` 网关工作进程；控制台打开即启动；关闭窗口隐藏到托盘、网关继续运行，从托盘退出才停止。底层保留仅重启网关（不中断 TUN）与完整重启服务的请求机制。
- **内置 sing-box**：打包产物内置 `bin/sing-box.exe`，支持解压目录版与单文件便携版 `Kiri.exe`。

项目仅供本机使用，不提供公共代理或公共 API。

## 项目结构

```text
src/
  main/        Electron 主进程与预加载脚本（IPC、窗口生命周期、提权、--snapshot/--supervisor）
  core/        网关服务、守护进程、订阅解析、入口探测、测速选线与配置生成
  renderer/    React 19 四页控制台界面（概览、节点、订阅、规则）
  shared/      共享类型、域名校验与日志脱敏
tools/         图标生成（build-icon.mjs）与核心下载校验（install-core.mjs）
assets/        生成的应用图标（kiri.png / kiri.ico）
bin/           sing-box 可执行文件与 SHA-256 来源清单（source.json）
config/        公共默认值（settings.json）、本机覆盖（settings.local.json）与生成配置（config.json）
tests/         Vitest 单元测试
docs/          架构、流量路径、桌面控制台、维护与验证文档
state/         订阅解析结果、节点凭据、入口历史与运行状态（不提交）
logs/          服务、网关与 sing-box 日志（不提交）
work/          打包产物（work/release/）、回滚备份与临时文件（不提交）
```

日常仅需通过控制台或手动编辑 `config/settings.local.json`；配置层次见 [`config/README.md`](config/README.md)。

## 开发与打包

### 环境准备

- Windows 10/11 x64
- Node.js 20+（仅源码开发与打包需要；打包后的 `Kiri.exe` 独立运行，无需安装 Node/Python）
- 启用 TUN 与开机自启时需要管理员权限

### 常用命令

```powershell
# 安装依赖并下载/校验 sing-box 核心
npm install
npm run install:core

# 构建图标、主进程与前端资源
npm run build

# 运行全套单元测试
npm test

# 开发态启动桌面控制台
npm start

# 打包解压目录版（输出至 work/release/win-unpacked/Kiri.exe）
npm run pack:dir

# 打包单文件便携版（输出至 work/release/Kiri.exe）
npm run pack:exe
```

## 桌面控制台使用

启动 `Kiri.exe` 后提供四个页面：

1. **概览**：服务与端口状态、TUN 冲突检测、**四段式代理模式热切换**（规则 / 直连 / 国内代理 / 国外代理）、**TUN 模式**与**系统代理**独立开关、后台服务模式（`KiriHelper`）与开机自启（`KiriService`，登录后静默驻留托盘，不弹出主窗口）。控制台启动即拉起网关；关闭窗口隐藏到托盘，从托盘退出才停止网关。
2. **节点**：按地区筛选与关键词搜索、单节点或筛选列表只读延迟测试（经控制器 `/proxies/{tag}/delay`，不切换节点）、点击行手动固定节点、自动选择（地区池 / 全部节点，可选应用前扫描）。
3. **订阅**：按卡片展示订阅名称（来自 `Content-Disposition`，缺失时显示「主订阅」）、节点数、更新时间与流量进度（来自 `Subscription-Userinfo`），支持强制刷新与导入新订阅 URL；界面和日志均不暴露订阅地址。
4. **规则**：编辑 `DirectDomains` 与 `ForeignDomains` 名单，支持「仅保存」与「保存并应用（完整重启含 TUN）」。

### 权限与 CLI 参数

- 默认以普通权限（`asInvoker`）启动；代理模式切换、节点选择、延迟测试、订阅导入/刷新、仅保存规则均可直接使用。
- **后台服务模式（推荐，类似 SakuraCat / Clash Verge）**：首次执行需要提权的操作时弹一次 UAC，自动注册并启动常驻 `KiriHelper` 后台服务（通过受令牌保护的本机回环 HTTP 通信）；此后普通权限打开 `Kiri.exe` 即可自动启停网关、直接开关 TUN、开关开机自启与应用规则，不再弹 UAC。
- 命令行参数：
  - `--root <目录>`：指定独立数据根目录（用于影子验证或多配置隔离）。
  - `--snapshot <文件>`：无界面只读导出当前状态 JSON 后立即退出，不弹窗、不执行任何变更。
  - `--instance <名称>`：使用独立 `userData` 以便与日常实例并存。
  - `--helper`：以无窗口后台特权服务模式运行（供 `KiriHelper` 计划任务使用）。
  - `--supervisor`：以无界面守护进程模式运行（由控制台启动网关服务时使用）。

## 注意事项

- 启用 TUN 前请关闭 Windows 系统代理与其他代理软件的 TUN 模式（检测到 `Meta`、`tun0` 等冲突 TUN 时，服务会安全拒绝启动并进入 `blocked` 状态）。
- 不要将 `config/settings.local.json`、`state/`、`logs/` 或订阅地址、Token、控制口令提交到仓库或公开分享。

## 更多文档

- [架构与组件](docs/ARCHITECTURE.md)
- [普通应用流量路径](docs/PACKET-FLOW.md)
- [桌面控制台](docs/GUI.md)
- [维护、诊断与恢复](docs/MAINTENANCE.md)
- [验证范围](docs/VERIFICATION.md)

## License

[GPL-3.0-or-later](LICENSE)

### 第三方声明

- **sing-box**：GPL-3.0-or-later。源码仓库不提交二进制，由 `tools/install-core.mjs` 按 `bin/source.json` 下载并校验 SHA-256，打包时随 `extraResources` 一起打入发布产物。
- **SakuraCat**：不随项目分发；仅导入用户提供的兼容 Trojan 订阅，运行时不依赖 SakuraCat 应用。
