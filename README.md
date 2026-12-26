# Kiri

简体中文 | [English](README.en.md)

Windows 本地代理网关与分流控制台。一个窗口管理订阅节点、国内中转、TUN 与系统代理；规则、直连、国内代理、海外代理四种模式一键切换。

[![Latest Release](https://img.shields.io/github/v/release/zrishen/kiri?label=release)](https://github.com/zrishen/kiri/releases/latest)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-2b6a7d)
[![License](https://img.shields.io/badge/license-GPL--3.0--orlater-6b7c93)](LICENSE)

![Kiri 控制台概览](docs/images/overview.png)

## 下载

前往 [Releases](https://github.com/zrishen/kiri/releases/latest)：

- `Kiri-Setup-<version>.exe`：安装版，支持应用内自动更新（推荐）
- `Kiri-Portable-<version>.exe`：单文件便携版，免安装，升级时下载新版替换即可

支持 Windows 10 / 11 x64。

## 为什么用 Kiri

- **三路分流**：国内域名直连，海外域名走订阅节点，其余走自己的国内中转；私有地址和局域网始终直连。
- **TUN 与系统代理独立**：TUN 全机透明接管；系统代理只接管浏览器等支持代理的应用，普通权限即可使用，不覆盖其他代理软件。检测到其他 TUN 会自动避让。
- **节点自动选线**：支持地区筛选、搜索和只读测速；可以手动固定，也可以自动优选。后台定时检查节点健康度，变慢或不可用时自动切换并观察回滚。
- **独立虚拟局域网**：独立侧栏页面展示在线设备与延迟，支持 EasyTier 直连（可选开启 P2P 直连，打洞失败自动回落中转）以及复用国内线路的 VLESS 中转。
- **一次授权，安静运行**：首次提权操作按提示授权一次，之后开关 TUN、应用规则和开机自启不再弹 UAC；关闭窗口驻留托盘不断网，退出才停止；登录后可静默后台启动。
- **本地优先**：订阅、节点和规则都保存在本机，界面和日志不显示订阅地址，不需要账号，也没有云端。

## 四种模式

| 模式 | 流量去向 |
|---|---|
| 规则 | 按直连 / 国内代理 / 海外代理三组域名自动分流 |
| 直连 | 全部直连 |
| 国内代理 | 全部走国内线路 |
| 海外代理 | 全部走订阅节点 |

规则模式下，未命中域名的兜底方式可选：直连、国内代理、海外代理或按 IP 归属判断。

## 快速上手

1. 下载安装版并启动（或直接运行便携版）。
2. 在「网络代理 → 线路配置」导入海外订阅，按需填写国内代理与节点中转拨号。
3. 在「网络代理 → 节点」手动固定节点或开启自动选线，在顶栏按需开启系统代理或 TUN 开关。
4. 如需组网，打开左侧「虚拟局域网」页面选择直连（可选 P2P）或 VLESS 中转并开启开关；托盘右键菜单也支持快捷切换。

> 开启 TUN 前请关闭 Windows 系统代理和其他代理软件的 TUN。Kiri 不提供公共节点或订阅，请使用自己的订阅和国内 VPS。

## 更多文档

- [桌面控制台](docs/GUI.md)
- [维护、诊断与恢复](docs/MAINTENANCE.md)
- [架构与组件](docs/ARCHITECTURE.md)
- [普通应用流量路径](docs/PACKET-FLOW.md)
- [验证范围](docs/VERIFICATION.md)

## License

[GPL-3.0-or-later](LICENSE)

内置于打包产物中的 `sing-box` 遵循 GPL-3.0-or-later；Kiri 不随项目分发 SakuraCat，仅兼容导入用户提供的 Trojan 订阅。
