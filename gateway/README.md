# gateway 包结构

```text
gateway/
  __init__.py
  __main__.py              # python -m gateway 的入口
  core/                    # 配置与共享基础件
    settings_config.py
    stable_json.py
  server/                  # 本地代理入口与状态
    unified_gateway.py
    status_monitor.py
  upstream/                # 代理上游与节点选择
    latency_selector.py
    route_policy.py
    sakura_subscription.py
    endpoint_catalog.py
    isolated_probes.py
    core_refresh.py
```

## 入口

- 生产网关：`python -m gateway.server.unified_gateway --mixed-port <port>`，或 `python -m gateway`
- 配置生成时由 PowerShell 调用的模块：
  - `python -m gateway.upstream.endpoint_catalog`
  - `python -m gateway.core.stable_json`
- 运维脚本调用的模块：
  - `python -m gateway.upstream.latency_selector --once`
  - `python -m gateway.upstream.core_refresh`
  - `python -m gateway.upstream.sakura_subscription`

运行这些模块时，工作目录必须是仓库根目录，或者把仓库根目录加入 `PYTHONPATH`。

## 数据与配置

- 运行时配置、订阅和状态在仓库根目录的 `config/`、`state/`、`logs/`，不在包内
- `settings.local.json` 保存本机覆盖值，`config.json` 由 `scripts/Generate-Config.ps1` 生成
- 本包不读取第三方模型目录或 DNS 覆盖文件

## 测试

对应测试在 `tests/`，例如 `test_gateway.py`、`test_latency_selector.py`、`test_endpoint_catalog.py`、`test_status_monitor.py`。修改模块后至少跑对应测试。
