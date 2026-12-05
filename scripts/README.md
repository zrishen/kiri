# scripts

所有 PowerShell、CMD 和 BAT 文件都集中在这里。日常入口、运行时、安装、订阅和诊断脚本不再放在项目根目录。

| 文件 | 用途 |
|---|---|
| `Start.bat` / `Stop.bat` / `Status.bat` | 启动、停止和查看状态 |
| `Restart-Gateway.bat` | 只重启 Python 网关进程 |
| `Restart-Service.bat` | 完整重启服务和 TUN |
| `Update-SakuraUpstream.bat` | 刷新 Sakura 订阅上游 |
| `Disable-Proxy.bat` / `Enable-Proxy.bat` | 关闭代理（全部直连）或恢复规则分流 |
| `Select-SakuraNode.bat` | 查看节点；手动固定原始节点；切换自动选择（全部或地区） |
| `Set-ProxyMode.ps1` | 通过控制器切换 Rule/Direct 模式，供代理开关脚本调用 |
| `Set-RuleDomains.ps1` | 保存桌面控制台编辑的直连/国外分流域名名单，只改 `config/settings.local.json` 对应键 |
| `Clean-Workspace.ps1` | 预览或清理生成缓存、过期暂存配置和诊断输出 |
| `Initialize-Project.ps1` | 检测网卡和 Python，生成 `config/settings.local.json` |
| `Install-Core.ps1` | 下载并校验 sing-box |
| `Install-Autostart.ps1` / `Disable-Autostart.ps1` | 注册/移除 `UnifiedSingBox` 计划任务 |
| `Enable-Autostart.bat` / `Disable-Autostart.bat` | 上述自启脚本的双击包装 |
| `Preflight.ps1` | 不修改 TUN 和系统代理的代理预检 |
| `Import-SakuraSubscription.ps1` | 导入 Sakura 订阅，地址写入 `config/settings.local.json` |
| `Apply-Upstream.ps1` | 重新应用 Sakura 订阅上游 |
| `Switch-SakuraRegion.ps1` | 查看或手动切换地区 |
| `Health.py` | 代理、DNS 和 TUN 健康检查 |
| `Build-Gui.ps1` | 构建 `gui/` 桌面控制台，产物写入 `work/gui/publish/` |
| `Build-Icon.ps1` | 生成桌面控制台的多尺寸 ICO 和侧栏 PNG，输出到 `gui/Assets/` |

`Generate-Config.ps1`、`Service.ps1` 和 `Common.ps1` 是运行时入口。
