# 内置 GeoIP 数据

`geoip-cn.json` 是中国大陆 IPv4 地址段（CIDR 字符串数组），用于「未命中兜底」的 GeoIP 模式：命中列表的 IP 走国内中转，其余走海外中转。数据随安装包分发，运行时不访问网络下载规则集。

- 来源：<https://github.com/17mon/china_ip_list>（`china_ip_list.txt`）
- 更新于：2026-12-14
- 范围：仅 IPv4。Kiri 的 DNS 策略固定为 `ipv4_only`，域名解析结果只会是 IPv4，因此单个 IPv4 列表足够。
- 运行时：启用 GeoIP 兜底时，`config-generator` 会把本数据写入 `<root>/state/rule-sets/geoip-cn.json`，sing-box 以 `local` + `source` 规则集加载。
- 更新方式：下载 `china_ip_list.txt`，提取每行 CIDR 生成 JSON 字符串数组，覆盖本文件后重新构建。
- 许可以上游仓库说明为准。
