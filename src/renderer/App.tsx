import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { countActiveLines, parseDomainLines } from '../shared/domains';
import { ActionResponse, DashboardSnapshot, KiriApi, NodeDelayResult, ProxyMode } from '../shared/types';

declare global {
  interface Window {
    kiri: KiriApi;
  }
}

type TabKey = 'overview' | 'nodes' | 'subscription' | 'rules';

const PAGE_META: Record<TabKey, { title: string; subtitle: string }> = {
  overview: { title: '概览', subtitle: '服务状态与常用开关' },
  nodes: { title: '节点', subtitle: '选择节点、查看地区并测试真实延迟' },
  subscription: { title: '订阅', subtitle: '订阅状态与流量' },
  rules: { title: '规则', subtitle: '直连、国外分流名单与国内兜底配置' },
};

function formatPhase(phase: string): string {
  switch (phase.toLowerCase()) {
    case 'running':
      return '运行中';
    case 'starting':
      return '启动中';
    case 'stopping':
      return '停止中';
    case 'stopped':
      return '已停止';
    case 'blocked':
      return '已阻塞';
    case 'recovering':
      return '恢复中';
    case 'failed':
      return '异常';
    case '':
      return '未知';
    default:
      return phase;
  }
}

function formatProxyMode(mode: string): string {
  switch (mode.toLowerCase()) {
    case 'rule':
      return '规则分流';
    case 'direct':
      return '全部直连';
    case 'domestic':
      return '国内代理';
    case 'foreign':
    case 'global':
      return '国外代理';
    case '':
      return '未知';
    default:
      return mode;
  }
}

function normalizeUiProxyMode(mode?: string | null): ProxyMode {
  switch (String(mode || '').trim().toLowerCase()) {
    case 'direct':
      return 'Direct';
    case 'domestic':
      return 'Domestic';
    case 'foreign':
    case 'global':
      return 'Foreign';
    default:
      return 'Rule';
  }
}

function formatHealth(health: string | null): string {
  if (!health) return '未测速';
  switch (health.toLowerCase()) {
    case 'healthy':
    case 'ok':
      return '健康';
    case 'degraded':
      return '降级';
    case 'low':
      return '质量偏低';
    case 'blocked':
      return 'ChatGPT 受限';
    case 'disconnected':
      return '连接断开';
    case 'unhealthy':
    case 'failed':
      return '异常';
    default:
      return '未知';
  }
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(val)} B`;
  return `${val.toFixed(idx >= 2 ? 2 : 1)} ${units[idx]}`;
}

function formatTimeShort(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface ConfirmState {
  message: string;
  danger?: boolean;
  onConfirm: () => void;
}

export function App() {
  const [tab, setTab] = useState<TabKey>('overview');
  const [snap, setSnap] = useState<DashboardSnapshot | null>(null);
  const [lastUpdated, setLastUpdated] = useState('尚未刷新');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('就绪');
  const [statusIsError, setStatusIsError] = useState(false);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  // Nodes page state
  const [nodeMode, setNodeMode] = useState<'auto' | 'manual'>('auto');
  const [autoScope, setAutoScope] = useState<'regions' | 'all'>('regions');
  const [scanNow, setScanNow] = useState(false);
  const [regionFilter, setRegionFilter] = useState('__ALL__');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingTag, setPendingTag] = useState<string | null>(null);
  const [delays, setDelays] = useState<Record<string, NodeDelayResult>>({});
  const [testingNodes, setTestingNodes] = useState(false);
  const cancelTestRef = useRef(false);
  const startupTestedRef = useRef(false);

  // Subscription page state
  const [importUrl, setImportUrl] = useState('');

  // Rules page state
  const [directText, setDirectText] = useState('');
  const [foreignText, setForeignText] = useState('');
  const [domesticText, setDomesticText] = useState('{}');
  const [savedDirectText, setSavedDirectText] = useState('');
  const [savedForeignText, setSavedForeignText] = useState('');
  const [savedDomesticText, setSavedDomesticText] = useState('{}');
  const [showDomesticEditor, setShowDomesticEditor] = useState(false);
  const rulesInitializedRef = useRef(false);

  const isBusy = busyAction !== null;
  const canControlService = Boolean(snap?.canControlService);
  const hasElevatedOrHelper = Boolean(snap?.elevated || snap?.helper.running);
  const tunEnabled = snap?.network.tunEnabled !== false;
  const canOperate = !isBusy && !testingNodes;
  const canOperateAdmin = canOperate && canControlService;
  const canOperateAutostart = canOperate && hasElevatedOrHelper;
  const isServiceRunning = Boolean(snap?.service.phase === 'running' && snap?.ports.publicOpen);
  const currentProxyMode = normalizeUiProxyMode(snap?.mode.proxy);

  const isRulesDirty =
    directText !== savedDirectText ||
    foreignText !== savedForeignText ||
    domesticText !== savedDomesticText;

  const refresh = useCallback(async (forceFull = false) => {
    try {
      const next = await window.kiri.getDashboard(forceFull);
      setSnap(next);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      setLastUpdated(`更新于 ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`);

      setNodeMode(next.node.selectionMode);
      setAutoScope(next.node.selectionScope);

      if (!rulesInitializedRef.current) {
        const dText = next.rules.directDomains.join('\n');
        const fText = next.rules.foreignDomains.join('\n');
        const domText = JSON.stringify(next.rules.domesticUpstream || {}, null, 2);
        setDirectText(dText);
        setForeignText(fText);
        setDomesticText(domText);
        setSavedDirectText(dText);
        setSavedForeignText(fText);
        setSavedDomesticText(domText);
        rulesInitializedRef.current = true;
      }
    } catch (err) {
      setStatusIsError(true);
      setStatusMessage(`刷新状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  useEffect(() => {
    void refresh(true);
    let tickCount = 0;
    const id = window.setInterval(() => {
      tickCount += 1;
      void refresh(tickCount % 6 === 0);
    }, 5000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const runAction = useCallback(
    async (label: string, fn: () => Promise<ActionResponse>) => {
      setBusyAction(label);
      setStatusIsError(false);
      setStatusMessage(`${label}…`);
      try {
        const res = await fn();
        setStatusIsError(!res.ok);
        setStatusMessage(res.message);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatusIsError(true);
        setStatusMessage(`${label}失败：${msg}`);
        return { ok: false, message: msg };
      } finally {
        setBusyAction(null);
        await refresh(true);
      }
    },
    [refresh],
  );

  const askConfirm = (message: string, onConfirm: () => void, danger = false) => {
    setConfirmState({ message, onConfirm, danger });
  };

  // Filtered nodes list
  const visibleNodes = useMemo(() => {
    const all = snap?.catalog.nodes ?? [];
    const q = searchQuery.trim().toLowerCase();
    return all.filter((n) => {
      if (regionFilter !== '__ALL__' && n.region !== regionFilter) return false;
      if (!q) return true;
      return (
        n.name.toLowerCase().includes(q) ||
        n.tag.toLowerCase().includes(q) ||
        n.region.toLowerCase().includes(q) ||
        n.group.toLowerCase().includes(q)
      );
    });
  }, [snap?.catalog.nodes, regionFilter, searchQuery]);

  const runDelayTests = useCallback(async (targets: Array<{ tag: string }>) => {
    if (targets.length === 0) return;
    cancelTestRef.current = false;
    setTestingNodes(true);
    setDelays((prev) => {
      const copy = { ...prev };
      for (const item of targets) {
        copy[item.tag] = { tag: item.tag, status: 'testing', delayMs: null, hint: '测试中…' };
      }
      return copy;
    });

    let cursor = 0;
    const concurrency = Math.min(4, targets.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < targets.length && !cancelTestRef.current) {
        const item = targets[cursor];
        cursor += 1;
        const result = await window.kiri.probeNodeDelay(item.tag);
        setDelays((prev) => ({
          ...prev,
          [item.tag]: cancelTestRef.current
            ? { tag: item.tag, status: 'untested', delayMs: null, hint: '测试已取消' }
            : result,
        }));
      }
    });

    await Promise.all(workers);

    if (cancelTestRef.current) {
      setDelays((prev) => {
        const copy = { ...prev };
        for (const item of targets) {
          if (copy[item.tag]?.status === 'testing') {
            copy[item.tag] = { tag: item.tag, status: 'untested', delayMs: null, hint: '测试已取消' };
          }
        }
        return copy;
      });
    }
    setTestingNodes(false);
  }, []);

  // Auto-test once on startup when controller is open and nodes exist
  useEffect(() => {
    if (
      !startupTestedRef.current &&
      snap &&
      snap.ports.controllerOpen &&
      snap.catalog.nodes.length > 0 &&
      !testingNodes
    ) {
      startupTestedRef.current = true;
      const timer = window.setTimeout(() => {
        void runDelayTests(snap.catalog.nodes);
      }, 800);
      return () => window.clearTimeout(timer);
    }
  }, [snap, testingNodes, runDelayTests]);

  const activeNodeTag = pendingTag || snap?.node.tag || null;
  const activeNodeName = useMemo(() => {
    if (pendingTag) {
      return snap?.catalog.nodes.find((n) => n.tag === pendingTag)?.name || pendingTag;
    }
    return snap?.node.name || '暂无节点信息';
  }, [pendingTag, snap]);

  const activeNodeDetail = useMemo(() => {
    if (pendingTag) return '切换中…';
    if (!snap) return '';
    const parts: string[] = [];
    if (snap.node.region && !activeNodeName.includes(snap.node.region)) {
      parts.push(snap.node.region);
    }
    parts.push(formatHealth(snap.node.health));
    if (snap.node.delayMs && snap.node.delayMs > 0) parts.push(`${snap.node.delayMs} ms`);
    if (snap.node.throughputKbps && snap.node.throughputKbps > 0) {
      parts.push(`${Math.round(snap.node.throughputKbps)} KB/s`);
    }
    return parts.join(' · ');
  }, [pendingTag, snap, activeNodeName]);

  const portsHint = useMemo(() => {
    if (!snap) return '';
    const parts: string[] = [];
    if (!snap.ports.publicOpen || !snap.ports.mixedOpen) {
      parts.push('端口未监听');
    }
    if (snap.network.tunEnabled) {
      parts.push(`TUN ${snap.network.tunUp ? '已接管' : '未接管'}`);
      if (snap.network.otherTun) {
        parts.push(`冲突 TUN：${snap.network.otherTun}`);
      }
    } else {
      parts.push('仅本地代理');
    }
    if (snap.systemProxy.ownedByKiri) {
      parts.push('系统代理 开');
    } else if (snap.systemProxy.enabled) {
      parts.push('外部系统代理');
    }
    return parts.join(' · ');
  }, [snap]);

  const lastRestartText = useMemo(() => {
    const lr = snap?.lastRestart;
    if (!lr || lr.ok === null) return '暂无重启记录';
    if (lr.ok) return `上次重启成功（${formatTimeShort(lr.finishedAt)}）`;
    return `上次重启失败：${lr.error || lr.phase || '未知原因'}`;
  }, [snap?.lastRestart]);

  const handleRowSwitch = async (tag: string) => {
    if (!canOperate || tag === activeNodeTag) return;
    setPendingTag(tag);
    try {
      const res = await runAction('切换节点', () => window.kiri.selectNode(tag));
      if (res.ok) {
        setNodeMode('manual');
      }
    } finally {
      setPendingTag(null);
    }
  };

  const handleImportSubscription = () => {
    const trimmed = importUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      setStatusIsError(true);
      setStatusMessage('请输入以 http:// 或 https:// 开头的订阅地址。');
      return;
    }
    askConfirm('导入订阅会覆盖当前订阅和节点列表。继续？', () => {
      void runAction('导入订阅', () => window.kiri.importSubscription(trimmed)).then((res) => {
        if (res.ok) setImportUrl('');
      });
    });
  };

  const parseRulesInputs = (): {
    ok: boolean;
    direct?: string[];
    foreign?: string[];
    domestic?: Record<string, unknown>;
    error?: string;
  } => {
    const directRes = parseDomainLines(directText, '直连域名');
    if (!directRes.ok) return { ok: false, error: directRes.error };
    const foreignRes = parseDomainLines(foreignText, '国外分流域名');
    if (!foreignRes.ok) return { ok: false, error: foreignRes.error };

    let parsedDomestic: Record<string, unknown> | undefined;
    if (domesticText !== savedDomesticText) {
      try {
        const obj = JSON.parse(domesticText || '{}');
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          return { ok: false, error: '国内兜底出站（DomesticUpstream）必须是合法 JSON 对象。' };
        }
        parsedDomestic = obj as Record<string, unknown>;
      } catch (err) {
        return {
          ok: false,
          error: `国内兜底出站 JSON 格式错误：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return { ok: true, direct: directRes.domains, foreign: foreignRes.domains, domestic: parsedDomestic };
  };

  const handleSaveRules = async (applyAfter: boolean) => {
    const parsed = parseRulesInputs();
    if (!parsed.ok) {
      setStatusIsError(true);
      setStatusMessage(parsed.error || '规则格式无效');
      return;
    }

    const doExec = async () => {
      const res = await runAction(applyAfter ? '保存并应用规则' : '保存规则', () =>
        applyAfter
          ? window.kiri.saveAndApplyRules(parsed.direct!, parsed.foreign!, parsed.domestic)
          : window.kiri.saveRules(parsed.direct!, parsed.foreign!, parsed.domestic),
      );
      if (res.ok) {
        const normDirect = parsed.direct!.join('\n');
        const normForeign = parsed.foreign!.join('\n');
        const normDom =
          parsed.domestic !== undefined ? JSON.stringify(parsed.domestic, null, 2) : savedDomesticText;
        setDirectText(normDirect);
        setForeignText(normForeign);
        setDomesticText(normDom);
        setSavedDirectText(normDirect);
        setSavedForeignText(normForeign);
        setSavedDomesticText(normDom);
      }
    };

    if (applyAfter) {
      const prompt = isRulesDirty
        ? '保存并应用会重新生成配置并完整重启服务（含 TUN），会短暂中断现有连接，通常需要 30–90 秒。继续？'
        : '当前规则已保存。应用需要完整重启服务（含 TUN），会短暂中断现有连接。继续？';
      askConfirm(prompt, () => void doExec(), true);
    } else {
      await doExec();
    }
  };

  const adminTooltip = !canControlService
    ? 'TUN 模式需要后台服务或管理员权限；也可关闭 TUN 开关以普通权限直接运行本地代理'
    : undefined;
  const autostartTooltip = !hasElevatedOrHelper
    ? '配置开机自启任务需要后台服务或管理员权限'
    : undefined;
  const showStatusBar = isBusy || statusIsError;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path
                d="M7 5v14M7 12l9-6.5M7 12l9.5 0M7 12l9 6.5"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
              />
              <circle cx="7" cy="12" r="2.2" fill="currentColor" />
              <circle cx="16.5" cy="5.5" r="2" fill="currentColor" />
              <circle cx="17.5" cy="12" r="2" fill="currentColor" />
              <circle cx="16.5" cy="18.5" r="2" fill="currentColor" />
            </svg>
          </div>
          <div>
            <div className="brand-title">Kiri</div>
            <div className="brand-sub">雾径控制台</div>
          </div>
        </div>

        <div className="nav-section-label">导航</div>
        <nav className="nav-list">
          {(
            [
              ['overview', '概览'],
              ['nodes', '节点'],
              ['subscription', '订阅'],
              ['rules', '规则'],
            ] as Array<[TabKey, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              className={`nav-item ${tab === key ? 'active' : ''}`}
              onClick={() => setTab(key)}
            >
              <NavIcon tab={key} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-status-label">服务状态</div>
          <div className="service-pill">
            <span className={`dot ${isServiceRunning ? 'ok' : 'danger'}`} />
            <span>{isServiceRunning ? '运行中' : formatPhase(snap?.service.phase || '')}</span>
          </div>
        </div>
      </aside>

      <main className="main-col">
        <header className="top-bar">
          <div>
            <div className="page-title">{PAGE_META[tab].title}</div>
            <div className="page-subtitle">{PAGE_META[tab].subtitle}</div>
          </div>
          <div className="top-actions">
            <span className="updated-text">{lastUpdated}</span>
            <button className="btn btn-secondary sm" disabled={isBusy} onClick={() => void refresh(true)}>
              刷新状态
            </button>
          </div>
        </header>

        <div className="content-wrap">
          {snap && snap.network.tunEnabled && !snap.canControlService && (
            <div className="elevation-banner">
              <div className="elevation-copy">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0 }}>
                  <circle cx="12" cy="12" r="9.5" stroke="#64748B" strokeWidth="1.8" />
                  <path d="M12 10.5v6M12 7.5h.01" stroke="#64748B" strokeWidth="2" strokeLinecap="round" />
                </svg>
                <span>
                  {snap.helper.installed
                    ? '后台服务 KiriHelper 未运行：点击右侧恢复免提权 TUN；或在下方关闭「TUN 模式」直接以普通权限运行本地代理 + 系统代理。'
                    : '当前已启用 TUN 模式：点击「安装后台服务」授权一次即可免 UAC 启停 TUN；也可关闭下方「TUN 模式」以普通权限直接配合系统代理使用。'}
                </span>
              </div>
              <div className="row-gap" style={{ flexShrink: 0 }}>
                <button
                  className="btn btn-primary sm"
                  disabled={isBusy}
                  onClick={() =>
                    void runAction(snap.helper.installed ? '启动后台服务' : '安装后台服务', () =>
                      window.kiri.installHelperService(),
                    )
                  }
                >
                  {snap.helper.installed ? '启动后台服务' : '安装后台服务（推荐）'}
                </button>
                <button
                  className="btn btn-secondary sm"
                  disabled={isBusy}
                  onClick={() => void runAction('管理员提权重启', () => window.kiri.restartElevated())}
                >
                  管理员重启
                </button>
              </div>
            </div>
          )}

          {tab === 'overview' && (
            <div>
              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-label">服务状态</div>
                  <div className="kpi-value">{formatPhase(snap?.service.phase || '')}</div>
                  <div className="kpi-hint">
                    {snap?.service.corePid ? `Core PID ${snap.service.corePid}` : '内核未运行'}
                  </div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-label">入口与接管</div>
                  <div className="kpi-value">
                    {snap ? `${snap.ports.publicPort} / ${snap.ports.mixedPort}` : '8799 / 12550'}
                  </div>
                  <div className="kpi-hint" title={portsHint}>
                    {portsHint || '—'}
                  </div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-label">代理模式</div>
                  <div className="kpi-value">{formatProxyMode(snap?.mode.proxy || '')}</div>
                  <div className="kpi-hint">
                    {snap?.http.reachable ? '本地网关可达' : '本地网关未响应'}
                  </div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-label">当前节点</div>
                  <div className="kpi-value" title={activeNodeName}>
                    {activeNodeName}
                  </div>
                  <div className="kpi-hint" title={snap?.node.reasons || activeNodeDetail}>
                    {activeNodeDetail || '—'}
                  </div>
                </div>
              </div>

              <div className="overview-split">
                <section className="panel">
                  <div className="panel-title">服务控制</div>
                  <div className="panel-hint">
                    重启网关仅替换本地代理与选路工作进程；完整重启会重建 TUN 并中断长连接。
                  </div>
                  <div className="ctrl-grid">
                    <button
                      className="btn btn-primary"
                      disabled={!canOperateAdmin}
                      title={adminTooltip}
                      onClick={() => void runAction('启动服务', () => window.kiri.startService())}
                    >
                      启动服务
                    </button>
                    <button
                      className="btn btn-danger"
                      disabled={!canOperateAdmin}
                      title={adminTooltip}
                      onClick={() =>
                        askConfirm(
                          '停止服务会断开网关 TUN 接管，并中断所有经网关的连接。继续？',
                          () => void runAction('停止服务', () => window.kiri.stopService()),
                          true,
                        )
                      }
                    >
                      停止服务
                    </button>
                    <button
                      className="btn btn-secondary"
                      disabled={!canOperate}
                      onClick={() =>
                        askConfirm(
                          '重启网关只替换本地代理与选路进程，不会改动 TUN 和 sing-box，但进行中的代理连接会中断。继续？',
                          () => void runAction('重启网关', () => window.kiri.restartGateway()),
                        )
                      }
                    >
                      重启网关
                    </button>
                    <button
                      className="btn btn-secondary"
                      disabled={!canOperateAdmin}
                      title={adminTooltip}
                      onClick={() =>
                        askConfirm(
                          '完整重启会中断 TUN 和所有进行中的长连接，通常需要 30–90 秒。请确认没有必须保留的长流。继续？',
                          () => void runAction('完整重启服务', () => window.kiri.restartService()),
                          true,
                        )
                      }
                    >
                      {tunEnabled ? '重启服务（含 TUN）' : '重启服务'}
                    </button>
                  </div>
                  <div className="panel-hint" style={{ marginTop: 14, marginBottom: 0 }}>
                    {lastRestartText}
                  </div>
                </section>

                <section className="panel">
                  <div className="panel-title">代理模式与接管</div>
                  <div className="panel-hint">四模式毫秒热切换；按需开关 TUN 全机接管或 Windows 系统代理。</div>

                  <div className="mode-segment" role="radiogroup" aria-label="代理模式">
                    {(
                      [
                        ['Rule', '规则', false, undefined],
                        ['Direct', '直连', false, undefined],
                        [
                          'Domestic',
                          '国内代理',
                          !snap?.mode.domesticConfigured,
                          !snap?.mode.domesticConfigured ? '请先在「规则」页配置国内代理出站（DomesticUpstream）' : undefined,
                        ],
                        [
                          'Foreign',
                          '国外代理',
                          (snap?.subscription.count ?? 0) === 0,
                          (snap?.subscription.count ?? 0) === 0 ? '请先在「订阅」页导入可用节点' : undefined,
                        ],
                      ] as Array<[ProxyMode, string, boolean, string | undefined]>
                    ).map(([modeKey, label, missingPrereq, tip]) => (
                      <button
                        key={modeKey}
                        type="button"
                        className={`mode-seg-btn ${currentProxyMode === modeKey ? 'active' : ''}`}
                        disabled={!canOperate || missingPrereq}
                        title={tip}
                        onClick={() => void runAction(`切换${label}`, () => window.kiri.setProxyMode(modeKey))}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="routing-badges">
                    <span className="badge">直连名单 {snap?.mode.directDomains ?? 0} 条</span>
                    <span className="badge">国外名单 {snap?.mode.foreignDomains ?? 0} 条</span>
                    <span className={`badge ${snap?.mode.domesticConfigured ? 'ok' : 'warn'}`}>
                      国内代理：{snap?.mode.domesticConfigured ? '已配置' : '未配置'}
                    </span>
                  </div>

                  <div className="divider" />

                  <div className="toggle-row">
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>TUN 模式</div>
                      <div className="kpi-hint" style={{ marginTop: 2 }}>
                        {tunEnabled
                          ? snap?.network.tunUp
                            ? `已接管全机流量（${snap.network.tunName}），无需再开系统代理`
                            : '已开启（全机透明接管，需后台服务或管理员）'
                          : '已关闭（仅本地 8799 代理，免管理员、可与其他 TUN 共存）'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={tunEnabled}
                      className={`toggle-switch ${tunEnabled ? 'on' : ''}`}
                      disabled={!canOperate || (!tunEnabled && !hasElevatedOrHelper)}
                      title={!tunEnabled && !hasElevatedOrHelper ? '开启 TUN 模式请先安装后台服务或管理员重启' : undefined}
                      onClick={() => {
                        const next = !tunEnabled;
                        if (isServiceRunning) {
                          askConfirm(
                            next
                              ? '开启 TUN 模式将重启服务并接管全机流量（会短暂中断连接）。继续？'
                              : '关闭 TUN 模式将重启为纯本地代理模式（仅 127.0.0.1:8799）。继续？',
                            () => void runAction(next ? '开启 TUN 模式' : '关闭 TUN 模式', () => window.kiri.setTunEnabled(next)),
                            true,
                          );
                        } else {
                          void runAction(next ? '开启 TUN 模式' : '关闭 TUN 模式', () => window.kiri.setTunEnabled(next));
                        }
                      }}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="toggle-row">
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>系统代理</div>
                      <div className="kpi-hint" style={{ marginTop: 2 }}>
                        {snap?.systemProxy.ownedByKiri
                          ? `已开启（127.0.0.1:${snap.ports.publicPort}，接管浏览器等，免管理员）`
                          : snap?.systemProxy.enabled
                            ? `当前由其他软件占用（${snap.systemProxy.server || '已开启'}）`
                            : '已关闭（日常轻量用可关闭 TUN 并开启此项）'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={Boolean(snap?.systemProxy.ownedByKiri)}
                      className={`toggle-switch ${snap?.systemProxy.ownedByKiri ? 'on' : ''}`}
                      disabled={!canOperate}
                      onClick={() => {
                        const next = !Boolean(snap?.systemProxy.ownedByKiri);
                        if (next && snap?.systemProxy.enabled && !snap.systemProxy.ownedByKiri) {
                          askConfirm(
                            `当前系统代理由其他软件设置为 ${snap.systemProxy.server || '未知地址'}，开启 Kiri 系统代理会覆盖它。继续？`,
                            () => void runAction('开启系统代理', () => window.kiri.setSystemProxy(true)),
                          );
                        } else {
                          void runAction(next ? '开启系统代理' : '关闭系统代理', () => window.kiri.setSystemProxy(next));
                        }
                      }}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="divider" />

                  <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>开机自启</div>
                      <div className="kpi-hint" style={{ marginTop: 2 }}>
                        {snap?.autostart.installed
                          ? `计划任务状态：${snap.autostart.state || '已注册'}`
                          : '计划任务 KiriService（未注册）'}
                      </div>
                    </div>
                    <div className="row-gap">
                      <button
                        className="btn btn-secondary sm"
                        disabled={!canOperateAutostart}
                        title={autostartTooltip}
                        onClick={() => void runAction('启用开机自启', () => window.kiri.enableAutostart())}
                      >
                        启用
                      </button>
                      <button
                        className="btn btn-danger sm"
                        disabled={!canOperateAutostart}
                        title={autostartTooltip}
                        onClick={() =>
                          askConfirm(
                            '关闭自启会禁用计划任务并请求停止当前服务。继续？',
                            () => void runAction('关闭开机自启', () => window.kiri.disableAutostart()),
                            true,
                          )
                        }
                      >
                        关闭
                      </button>
                    </div>
                  </div>

                  <div className="divider" />

                  <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>后台服务模式</div>
                      <div className="kpi-hint" style={{ marginTop: 2 }}>
                        {snap?.helper.running
                          ? `运行中（PID ${snap.helper.pid ?? '—'}，普通权限免提权）`
                          : snap?.helper.installed
                            ? '已安装（当前未运行）'
                            : '未安装（安装一次后无需管理员重启）'}
                      </div>
                    </div>
                    <div className="row-gap">
                      {snap?.helper.running ? (
                        <button
                          className="btn btn-danger sm"
                          disabled={!canOperate}
                          onClick={() =>
                            askConfirm(
                              '卸载后台服务后，后续启停 TUN 或完整重启将需要重新授权。继续？',
                              () => void runAction('卸载后台服务', () => window.kiri.uninstallHelperService()),
                              true,
                            )
                          }
                        >
                          卸载服务
                        </button>
                      ) : (
                        <button
                          className="btn btn-primary sm"
                          disabled={!canOperate}
                          onClick={() =>
                            void runAction(snap?.helper.installed ? '启动后台服务' : '安装后台服务', () =>
                              window.kiri.installHelperService(),
                            )
                          }
                        >
                          {snap?.helper.installed ? '启动服务' : '安装服务'}
                        </button>
                      )}
                    </div>
                  </div>
                </section>
              </div>
            </div>
          )}

          {tab === 'nodes' && (
            <div className="nodes-page">
              <div className="toolbar-row">
                <div className="radio-group">
                  <label className="radio-label">
                    <input
                      type="radio"
                      checked={nodeMode === 'auto'}
                      onChange={() => setNodeMode('auto')}
                    />
                    <span>自动选择</span>
                  </label>
                  <label className="radio-label">
                    <input
                      type="radio"
                      checked={nodeMode === 'manual'}
                      onChange={() => setNodeMode('manual')}
                    />
                    <span>手动固定</span>
                  </label>

                  {nodeMode === 'auto' && (
                    <>
                      <span className="v-sep" />
                      <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>自动范围</span>
                      <label className="radio-label">
                        <input
                          type="radio"
                          checked={autoScope === 'regions'}
                          onChange={() => setAutoScope('regions')}
                        />
                        <span>地区池</span>
                      </label>
                      <label className="radio-label">
                        <input
                          type="radio"
                          checked={autoScope === 'all'}
                          onChange={() => setAutoScope('all')}
                        />
                        <span>全部节点</span>
                      </label>
                    </>
                  )}
                </div>

                <div className="row-gap">
                  <button
                    className="btn btn-secondary sm"
                    disabled={!canOperate || visibleNodes.length === 0}
                    onClick={() => void runDelayTests(visibleNodes)}
                  >
                    测试
                  </button>
                  {testingNodes && (
                    <button
                      className="btn btn-danger sm"
                      onClick={() => {
                        cancelTestRef.current = true;
                      }}
                    >
                      停止
                    </button>
                  )}
                </div>
              </div>

              <div className="toolbar-row">
                <select
                  className="select"
                  style={{ width: 195 }}
                  value={regionFilter}
                  onChange={(e) => setRegionFilter(e.target.value)}
                >
                  <option value="__ALL__">全部地区 ({snap?.catalog.nodes.length ?? 0})</option>
                  {(snap?.catalog.regions ?? []).map((r) => (
                    <option key={r.name} value={r.name}>
                      {r.name} ({r.count})
                    </option>
                  ))}
                </select>
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 220 }}
                  placeholder="搜索节点、标签或地区"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <div className="pinned-banner">
                <div className="row-gap" style={{ minWidth: 0 }}>
                  <span className="dot ok" />
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>当前节点</span>
                  <strong style={{ fontSize: 13 }}>{activeNodeName}</strong>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }} title={snap?.node.reasons}>
                  {activeNodeDetail}
                </span>
              </div>

              <div className="table-wrap">
                <table className="node-table">
                  <thead>
                    <tr>
                      <th style={{ width: 54, textAlign: 'center' }}>当前</th>
                      <th>节点</th>
                      <th style={{ width: 120 }}>地区</th>
                      <th style={{ width: 110 }}>标签</th>
                      <th style={{ width: 100 }}>延迟</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleNodes.length === 0 ? (
                      <tr>
                        <td colSpan={5} style={{ textAlign: 'center', padding: 28, color: 'var(--text-muted)' }}>
                          暂无可展示节点（请先在「订阅」页导入订阅）
                        </td>
                      </tr>
                    ) : (
                      visibleNodes.map((n) => {
                        const isCurr = n.tag === activeNodeTag;
                        const d = delays[n.tag];
                        let delayText = '—';
                        let delayClass = 'delay-muted';
                        if (d?.status === 'testing') {
                          delayText = '测试中…';
                          delayClass = 'delay-testing';
                        } else if (d?.status === 'ok' && d.delayMs !== null) {
                          delayText = `${d.delayMs} ms`;
                          delayClass = 'delay-ok';
                        } else if (d?.status === 'timeout') {
                          delayText = '超时';
                          delayClass = 'delay-err';
                        } else if (d?.status === 'error') {
                          delayText = '失败';
                          delayClass = 'delay-err';
                        }

                        return (
                          <tr
                            key={n.tag}
                            className={isCurr ? 'selected' : ''}
                            onClick={() => void handleRowSwitch(n.tag)}
                          >
                            <td style={{ textAlign: 'center' }}>
                              {isCurr && <span className="dot accent" />}
                            </td>
                            <td title={n.name}>{n.name}</td>
                            <td>{n.region}</td>
                            <td style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}>{n.tag}</td>
                            <td className={delayClass} title={d?.hint || ''}>
                              {delayText}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {nodeMode === 'auto' && (
                <div className="auto-bar">
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    自动选择会按测速结果维护当前节点；勾选「应用前扫描」会在应用前重新扫描候选节点。
                  </span>
                  <div className="row-gap">
                    <label className="radio-label">
                      <input
                        type="checkbox"
                        checked={scanNow}
                        onChange={(e) => setScanNow(e.target.checked)}
                      />
                      <span>应用前扫描</span>
                    </label>
                    <button
                      className="btn btn-primary"
                      disabled={!canOperate}
                      onClick={() => {
                        const run = () =>
                          void runAction('应用自动选择', () =>
                            window.kiri.applyAutoSelection(autoScope, scanNow),
                          );
                        if (scanNow) {
                          askConfirm(
                            '应用前扫描会重新扫描候选节点，可能持续数分钟，并会短暂影响当前选路。继续？',
                            run,
                          );
                        } else {
                          run();
                        }
                      }}
                    >
                      应用自动选择
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'subscription' && (
            <div>
              <div className="panel">
                <div className="panel-title">导入订阅地址</div>
                <div className="row-gap" style={{ marginTop: 10 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    type="url"
                    placeholder="粘贴 Trojan 订阅地址（https://...）"
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={!canOperate || !importUrl.trim()}
                    onClick={handleImportSubscription}
                  >
                    导入
                  </button>
                </div>
                <div className="kpi-hint" style={{ marginTop: 8 }}>
                  订阅地址只用于导入，不会显示在界面或日志中。
                </div>
              </div>

              <div style={{ marginTop: 20 }}>
                <div className="panel-title">已导入订阅</div>
                {snap?.subscription.urlConfigured ? (
                  <div className="sub-card">
                    <div className="sub-header">
                      <div>
                        <div style={{ fontSize: 15, fontWeight: 600 }}>{snap.subscription.name}</div>
                        <div className="kpi-hint" style={{ marginTop: 4 }}>
                          可用节点：{snap.subscription.count} 个
                          {snap.subscription.updatedAt
                            ? ` · 更新于 ${formatTimeShort(snap.subscription.updatedAt)}`
                            : ''}
                        </div>
                      </div>
                      <button
                        className="btn btn-secondary sm"
                        disabled={!canOperate}
                        onClick={() =>
                          askConfirm(
                            '强制刷新订阅会重新下载节点配置，可能替换当前选中的节点。继续？',
                            () => void runAction('强制刷新订阅', () => window.kiri.refreshSubscription()),
                          )
                        }
                      >
                        强制刷新
                      </button>
                    </div>

                    <div className="sub-metrics">
                      <div>
                        <div className="kpi-label">已用</div>
                        <div style={{ fontSize: 15, fontWeight: 600 }}>
                          {formatBytes(snap.subscription.usedBytes)}
                        </div>
                      </div>
                      <div>
                        <div className="kpi-label">总量</div>
                        <div style={{ fontSize: 15, fontWeight: 600 }}>
                          {formatBytes(snap.subscription.totalBytes)}
                        </div>
                      </div>
                    </div>

                    {snap.subscription.totalBytes === null && (
                      <div className="kpi-hint" style={{ marginTop: 10 }}>
                        点「强制刷新」获取订阅流量；仍为空表示服务商没有提供该数据。
                      </div>
                    )}

                    {snap.subscription.ok === false && (
                      <div style={{ marginTop: 10, color: 'var(--danger)', fontSize: 12 }}>
                        上次刷新失败：{snap.subscription.error || '请点击「强制刷新」重试'}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="panel-hint" style={{ marginTop: 8 }}>
                    尚未导入订阅。在上方粘贴订阅地址后，这里会出现订阅块。
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'rules' && (
            <div>
              <div className="panel-hint">
                每行填写一个域名后缀（如 <code>example.com</code>），空行和 <code>#</code> 注释会被忽略；未命中两份名单的公网流量走国内兜底出站。
              </div>

              <div className="rule-block">
                <div className="rule-head">
                  <span style={{ fontWeight: 600 }}>直连域名（DirectDomains）</span>
                  <span className="kpi-hint">共 {countActiveLines(directText)} 条</span>
                </div>
                <textarea
                  className="textarea"
                  rows={7}
                  spellCheck={false}
                  value={directText}
                  onChange={(e) => setDirectText(e.target.value)}
                  placeholder="每行一个域名，例如：&#10;qq.com&#10;bilibili.com"
                />
              </div>

              <div className="rule-block">
                <div className="rule-head">
                  <span style={{ fontWeight: 600 }}>国外分流域名（ForeignDomains）</span>
                  <span className="kpi-hint">共 {countActiveLines(foreignText)} 条</span>
                </div>
                <textarea
                  className="textarea"
                  rows={8}
                  spellCheck={false}
                  value={foreignText}
                  onChange={(e) => setForeignText(e.target.value)}
                />
              </div>

              <div className="rule-block">
                <div className="rule-head">
                  <button
                    className="btn btn-secondary sm"
                    onClick={() => setShowDomesticEditor((v) => !v)}
                  >
                    {showDomesticEditor ? '收起国内兜底出站配置' : '配置国内兜底出站（DomesticUpstream JSON）'}
                  </button>
                  <span className={`badge ${snap?.mode.domesticConfigured ? 'ok' : 'warn'}`}>
                    {snap?.mode.domesticConfigured ? '已配置' : '未配置（可选，国内代理用）'}
                  </span>
                </div>
                {showDomesticEditor && (
                  <textarea
                    className="textarea"
                    rows={6}
                    spellCheck={false}
                    value={domesticText}
                    onChange={(e) => setDomesticText(e.target.value)}
                  />
                )}
              </div>

              <div className="rules-footer">
                <span className={isRulesDirty ? 'dirty-warn' : 'dirty-clean'}>
                  {isRulesDirty ? '有未保存的修改' : '已与配置文件同步'}
                </span>
                <div className="row-gap">
                  <button
                    className="btn btn-secondary"
                    disabled={!canOperate || !isRulesDirty}
                    onClick={() => {
                      setDirectText(savedDirectText);
                      setForeignText(savedForeignText);
                      setDomesticText(savedDomesticText);
                    }}
                  >
                    撤销修改
                  </button>
                  <button
                    className="btn btn-secondary"
                    disabled={!canOperate || !isRulesDirty}
                    onClick={() => void handleSaveRules(false)}
                  >
                    仅保存
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={!canOperateAdmin}
                    title={adminTooltip}
                    onClick={() => void handleSaveRules(true)}
                  >
                    保存并应用
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {showStatusBar && (
          <footer className={`status-bar ${statusIsError ? 'error' : 'normal'}`}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {statusMessage}
            </span>
            {isBusy && (
              <div className="row-gap" style={{ flexShrink: 0 }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{busyAction}</span>
                <div className="progress-track">
                  <div className="progress-fill" />
                </div>
              </div>
            )}
          </footer>
        )}
      </main>

      {confirmState && (
        <div className="modal-backdrop" onClick={() => setConfirmState(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">确认操作</div>
            <div className="modal-body">{confirmState.message}</div>
            <div className="modal-actions">
              <button className="btn btn-secondary" autoFocus onClick={() => setConfirmState(null)}>
                取消
              </button>
              <button
                className={`btn ${confirmState.danger ? 'btn-danger' : 'btn-primary'}`}
                onClick={() => {
                  const fn = confirmState.onConfirm;
                  setConfirmState(null);
                  fn();
                }}
              >
                确认继续
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function NavIcon({ tab }: { tab: TabKey }) {
  switch (tab) {
    case 'overview':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path
            d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1v-9.5Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'nodes':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M3.6 9h16.8M3.6 15h16.8M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      );
    case 'subscription':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <rect x="4" y="4" width="16" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
          <path d="M8 9h8M8 13h8M8 17h5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'rules':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path
            d="M4 6h16l-6.2 7.2V19l-3.6-1.8v-4L4 6Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
