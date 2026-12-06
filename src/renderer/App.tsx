import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import kiriIconUrl from './kiri-icon.png';
import { countActiveLines, parseDomesticUpstreamJson, parseDomainLines } from '../shared/domains';
import { ActionResponse, DashboardSnapshot, KiriApi, NodeDelayResult, ProxyMode } from '../shared/types';

declare global {
  interface Window {
    kiri: KiriApi;
  }
}

type TabKey = 'overview' | 'nodes' | 'upstreams' | 'rules';

const PAGE_META: Record<TabKey, { title: string; subtitle: string }> = {
  overview: { title: '概览', subtitle: '运行状态、路由模式与流量接管开关' },
  nodes: { title: '节点', subtitle: '选择国外代理节点、按地区筛选并测试延迟' },
  upstreams: { title: '线路配置', subtitle: '管理国外订阅节点与国内代理出站（VPS）' },
  rules: { title: '分流规则', subtitle: '独立管理直连域名与国外分流名单' },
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
      return '未启动';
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
      return '规则分流';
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
      return '受限';
    case 'disconnected':
      return '断开';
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
  const [statusMessage, setStatusMessage] = useState('');
  const [statusIsError, setStatusIsError] = useState(false);
  const [statusVisible, setStatusVisible] = useState(false);
  const statusTimerRef = useRef<number | null>(null);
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

  // Upstreams page state (Subscription + Domestic VPS)
  const [importUrl, setImportUrl] = useState('');
  const [domesticText, setDomesticText] = useState('{}');
  const [savedDomesticText, setSavedDomesticText] = useState('{}');

  // Rules page state (Domain lists ONLY)
  const [directText, setDirectText] = useState('');
  const [foreignText, setForeignText] = useState('');
  const [savedDirectText, setSavedDirectText] = useState('');
  const [savedForeignText, setSavedForeignText] = useState('');
  const editorsInitializedRef = useRef(false);

  const isBusy = busyAction !== null;
  const tunEnabled = Boolean(snap?.network.tunEnabled);
  const canOperate = !isBusy;
  const isServiceRunning = Boolean(snap?.service.phase === 'running' && snap?.ports.publicOpen);
  const currentProxyMode = normalizeUiProxyMode(snap?.mode.proxy);

  const isRulesDirty = directText !== savedDirectText || foreignText !== savedForeignText;
  const isDomesticDirty = domesticText !== savedDomesticText;

  const showTransientStatus = useCallback((message: string, isError: boolean) => {
    setStatusIsError(isError);
    setStatusMessage(message);
    setStatusVisible(true);
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    statusTimerRef.current = window.setTimeout(
      () => {
        setStatusVisible(false);
        statusTimerRef.current = null;
      },
      isError ? 7000 : 4000,
    );
  }, []);

  const refresh = useCallback(async (forceFull = false) => {
    try {
      const next = await window.kiri.getDashboard(forceFull);
      setSnap(next);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      setLastUpdated(`更新于 ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`);

      setNodeMode(next.node.selectionMode);
      setAutoScope(next.node.selectionScope);

      if (!editorsInitializedRef.current) {
        const dText = next.rules.directDomains.join('\n');
        const fText = next.rules.foreignDomains.join('\n');
        const domObj = next.rules.domesticUpstream || {};
        const domText = Object.keys(domObj).length > 0 ? JSON.stringify(domObj, null, 2) : '';
        setDirectText(dText);
        setForeignText(fText);
        setSavedDirectText(dText);
        setSavedForeignText(fText);
        setDomesticText(domText);
        setSavedDomesticText(domText);
        editorsInitializedRef.current = true;
      }
    } catch (err) {
      showTransientStatus(`刷新状态失败：${err instanceof Error ? err.message : String(err)}`, true);
    }
  }, [showTransientStatus]);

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
      setStatusVisible(true);
      try {
        const res = await fn();
        showTransientStatus(res.message, !res.ok);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showTransientStatus(`${label}失败：${msg}`, true);
        return { ok: false, message: msg };
      } finally {
        setBusyAction(null);
        await refresh(true);
      }
    },
    [refresh, showTransientStatus],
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

  useEffect(() => {
    if (
      tab === 'nodes' &&
      !startupTestedRef.current &&
      snap &&
      snap.ports.controllerOpen &&
      snap.catalog.nodes.length > 0 &&
      !testingNodes
    ) {
      startupTestedRef.current = true;
      const timer = window.setTimeout(() => {
        void runDelayTests(snap.catalog.nodes);
      }, 400);
      return () => window.clearTimeout(timer);
    }
  }, [tab, snap, testingNodes, runDelayTests]);

  const activeNodeTag = pendingTag || snap?.node.tag || null;
  const activeNodeName = useMemo(() => {
    if (pendingTag) {
      return snap?.catalog.nodes.find((n) => n.tag === pendingTag)?.name || pendingTag;
    }
    return snap?.node.name || '未选择节点';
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

  const domesticSummary = useMemo(() => {
    const dom = snap?.rules.domesticUpstream;
    if (!dom || !dom.type) return null;
    const proto = String(dom.type).toUpperCase();
    const host = dom.server ? String(dom.server) : '';
    const port = dom.server_port ? `:${dom.server_port}` : '';
    return host ? `${proto} · ${host}${port}` : proto;
  }, [snap?.rules.domesticUpstream]);

  const trafficPercent = useMemo(() => {
    const used = snap?.subscription.usedBytes;
    const total = snap?.subscription.totalBytes;
    if (used === null || used === undefined || !total || total <= 0) return null;
    return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
  }, [snap?.subscription.usedBytes, snap?.subscription.totalBytes]);

  const handleRowSwitch = async (tag: string) => {
    if (!canOperate || tag === activeNodeTag) return;
    setPendingTag(tag);
    try {
      const res = await runAction('切换节点', () => window.kiri.selectNode(tag));
      if (res.ok) setNodeMode('manual');
    } finally {
      setPendingTag(null);
    }
  };

  const handleImportSubscription = () => {
    const trimmed = importUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      showTransientStatus('请输入以 http:// 或 https:// 开头的订阅地址。', true);
      return;
    }
    askConfirm('导入订阅会覆盖当前订阅和节点列表。继续？', () => {
      void runAction('导入订阅', () => window.kiri.importSubscription(trimmed)).then((res) => {
        if (res.ok) setImportUrl('');
      });
    });
  };

  const handleSaveRules = async (applyAfter: boolean) => {
    const directRes = parseDomainLines(directText, '直连域名');
    if (!directRes.ok) {
      showTransientStatus(directRes.error || '直连域名格式无效', true);
      return;
    }
    const foreignRes = parseDomainLines(foreignText, '国外分流域名');
    if (!foreignRes.ok) {
      showTransientStatus(foreignRes.error || '国外分流域名格式无效', true);
      return;
    }

    const doExec = async () => {
      const res = await runAction(applyAfter ? '保存并应用分流规则' : '保存分流规则', () =>
        applyAfter
          ? window.kiri.saveAndApplyRules(directRes.domains, foreignRes.domains)
          : window.kiri.saveRules(directRes.domains, foreignRes.domains),
      );
      if (res.ok) {
        const normD = directRes.domains.join('\n');
        const normF = foreignRes.domains.join('\n');
        setDirectText(normD);
        setForeignText(normF);
        setSavedDirectText(normD);
        setSavedForeignText(normF);
      }
    };

    if (applyAfter && isServiceRunning) {
      askConfirm(
        '保存并应用会重新生成配置并重启服务，会短暂中断现有连接。继续？',
        () => void doExec(),
        true,
      );
    } else {
      await doExec();
    }
  };

  const handleSaveDomestic = async (applyAfter: boolean) => {
    const domRes = parseDomesticUpstreamJson(domesticText);
    if (!domRes.ok) {
      showTransientStatus(domRes.error || '国内代理 JSON 格式无效', true);
      return;
    }
    const currentDirect = snap?.rules.directDomains ?? [];
    const currentForeign = snap?.rules.foreignDomains ?? [];
    const cleanObj = domRes.value ?? {};
    const prettyText = Object.keys(cleanObj).length > 0 ? JSON.stringify(cleanObj, null, 2) : '';

    const doExec = async () => {
      const res = await runAction(applyAfter ? '保存并应用国内代理' : '保存国内代理配置', () =>
        applyAfter
          ? window.kiri.saveAndApplyRules(currentDirect, currentForeign, cleanObj)
          : window.kiri.saveRules(currentDirect, currentForeign, cleanObj),
      );
      if (res.ok) {
        setDomesticText(prettyText);
        setSavedDomesticText(prettyText);
      }
    };

    if (applyAfter && isServiceRunning) {
      askConfirm('应用国内代理配置将重启服务以重新加载出站。继续？', () => void doExec(), true);
    } else {
      await doExec();
    }
  };

  const handleTestDomestic = () => {
    const domRes = parseDomesticUpstreamJson(domesticText);
    if (!domRes.ok) {
      showTransientStatus(domRes.error || '国内代理 JSON 格式无效', true);
      return;
    }
    if (!domRes.value || Object.keys(domRes.value).length === 0) {
      showTransientStatus('请先粘贴国内代理出站 JSON 后再测试。', true);
      return;
    }
    const pretty = JSON.stringify(domRes.value, null, 2);
    if (pretty !== domesticText) setDomesticText(pretty);
    void runAction('测试国内代理连通性', () => window.kiri.testDomesticUpstream(domRes.value!));
  };

  const handleFormatDomestic = () => {
    const domRes = parseDomesticUpstreamJson(domesticText);
    if (!domRes.ok) {
      showTransientStatus(domRes.error || '国内代理 JSON 格式无效', true);
      return;
    }
    const obj = domRes.value ?? {};
    setDomesticText(Object.keys(obj).length > 0 ? JSON.stringify(obj, null, 2) : '');
    showTransientStatus('已自动去壳并格式化 JSON。', false);
  };

  const heroOrbClass = isServiceRunning
    ? 'running'
    : snap?.service.phase === 'blocked'
      ? 'blocked'
      : 'stopped';

  const intakeSummary = useMemo(() => {
    if (!snap) return '—';
    const items: string[] = [];
    if (snap.network.tunEnabled) {
      items.push(snap.network.tunUp ? `TUN 已接管 (${snap.network.tunName})` : 'TUN 已开启');
    }
    if (snap.systemProxy.ownedByKiri) {
      items.push(`系统代理 :${snap.ports.publicPort}`);
    }
    if (items.length === 0) {
      items.push(`仅本地代理 127.0.0.1:${snap.ports.publicPort}`);
    }
    if (snap.network.tunEnabled && snap.network.otherTun) {
      items.push(`检测到冲突 TUN: ${snap.network.otherTun}`);
    }
    return items.join(' · ');
  }, [snap]);

  const showToast = isBusy || statusVisible;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="window-drag-strip" aria-hidden="true" />
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <img src={kiriIconUrl} alt="Kiri" className="brand-icon-img" />
          </div>
          <div>
            <div className="brand-title">Kiri</div>
            <div className="brand-sub">可狸网关</div>
          </div>
        </div>

        <div className="nav-section-label">工作区</div>
        <nav className="nav-list">
          {(
            [
              ['overview', '概览', null],
              ['nodes', '节点', snap?.catalog.nodes.length ? String(snap.catalog.nodes.length) : null],
              ['upstreams', '线路配置', isDomesticDirty ? '•' : null],
              ['rules', '分流规则', isRulesDirty ? '•' : null],
            ] as Array<[TabKey, string, string | null]>
          ).map(([key, label, badge]) => (
            <button
              key={key}
              className={`nav-item ${tab === key ? 'active' : ''}`}
              onClick={() => setTab(key)}
            >
              <NavIcon tab={key} />
              <span>{label}</span>
              {badge && <span className="nav-badge">{badge}</span>}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-status-row">
            <div className="service-pill">
              <span className={`dot ${isServiceRunning ? 'ok' : snap?.service.phase === 'blocked' ? 'warn' : 'danger'}`} />
              <span>{isServiceRunning ? '运行中' : formatPhase(snap?.service.phase || '')}</span>
            </div>
            <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>{formatProxyMode(currentProxyMode)}</span>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            端口 {snap ? snap.ports.publicPort : 8799} · {tunEnabled ? 'TUN' : '本地代理'}
          </div>
        </div>
      </aside>

      <main className="main-col">
        <div className="window-drag-strip" aria-hidden="true" />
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

        <div className={`content-wrap ${tab === 'nodes' || tab === 'rules' ? 'no-scroll' : ''}`}>
          {tab === 'overview' && (
            <div className="overview-stack">
              {/* Hero Status & Primary Service Controls */}
              <section className="hero-card">
                <div className="hero-left">
                  <div className={`hero-orb ${heroOrbClass}`}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                      <path
                        d="M12 3v9M18.36 6.64a9 9 0 1 1-12.73 0"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                      />
                    </svg>
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div className="hero-title-row">
                      <span className="hero-status">
                        {isServiceRunning ? '服务运行中' : formatPhase(snap?.service.phase || '')}
                      </span>
                      <span className={`pill ${isServiceRunning ? 'ok' : 'accent'}`}>
                        {formatProxyMode(currentProxyMode)}
                      </span>
                    </div>
                    <div className="hero-meta">
                      <span>{intakeSummary}</span>
                      {snap?.service.corePid && <span>· Core PID {snap.service.corePid}</span>}
                    </div>
                  </div>
                </div>

                <div className="hero-actions">
                  {!isServiceRunning ? (
                    <button
                      className="btn btn-primary"
                      disabled={!canOperate}
                      onClick={() => void runAction('启动服务', () => window.kiri.startService())}
                    >
                      启动服务
                    </button>
                  ) : (
                    <button
                      className="btn btn-danger"
                      disabled={!canOperate}
                      onClick={() =>
                        askConfirm(
                          '停止服务会中断所有经 Kiri 网关的连接（并自动清理 Kiri 开启的系统代理）。继续？',
                          () => void runAction('停止服务', () => window.kiri.stopService()),
                          true,
                        )
                      }
                    >
                      停止服务
                    </button>
                  )}
                  <button
                    className="btn btn-secondary"
                    disabled={!canOperate}
                    onClick={() =>
                      askConfirm(
                        '重启网关仅替换本地代理与选路进程，不影响 TUN 与核心。继续？',
                        () => void runAction('重启网关', () => window.kiri.restartGateway()),
                      )
                    }
                  >
                    重启网关
                  </button>
                  <button
                    className="btn btn-secondary"
                    disabled={!canOperate}
                    onClick={() =>
                      askConfirm(
                        tunEnabled
                          ? '完整重启会重建 TUN 并短暂中断长连接，通常需要 30–90 秒。继续？'
                          : '重启服务会重新加载配置并短暂中断当前连接。继续？',
                        () => void runAction('重启服务', () => window.kiri.restartService()),
                        true,
                      )
                    }
                  >
                    {tunEnabled ? '完整重启' : '重启服务'}
                  </button>
                </div>
              </section>

              {/* 4-Mode Selector Card */}
              <section className="card">
                <div className="card-head">
                  <div>
                    <div className="card-title">代理路由模式</div>
                    <div className="card-hint">毫秒级热切换，私有与局域网地址始终直连。</div>
                  </div>
                  {snap?.node.name && (
                    <button
                      type="button"
                      className="pill accent clickable"
                      onClick={() => setTab('nodes')}
                      title="点击前往节点页切换"
                    >
                      国外节点：{activeNodeName}
                    </button>
                  )}
                </div>

                <div className="mode-grid" role="radiogroup" aria-label="代理路由模式">
                  {(
                    [
                      ['Rule', '规则', '直连/国外/国内三路分流', false, undefined],
                      ['Direct', '直连', '全部公网走物理网卡直连', false, undefined],
                      [
                        'Domestic',
                        '国内代理',
                        snap?.mode.domesticConfigured ? '全部公网走国内 VPS 出站' : '需先在「线路配置」填写',
                        !snap?.mode.domesticConfigured,
                        !snap?.mode.domesticConfigured ? '请先在「线路配置」中配置国内代理出站' : undefined,
                      ],
                      [
                        'Foreign',
                        '国外代理',
                        (snap?.subscription.count ?? 0) > 0 ? '全部公网走国外订阅节点' : '需先在「线路配置」导入',
                        (snap?.subscription.count ?? 0) === 0,
                        (snap?.subscription.count ?? 0) === 0 ? '请先在「线路配置」中导入可用节点' : undefined,
                      ],
                    ] as Array<[ProxyMode, string, string, boolean, string | undefined]>
                  ).map(([modeKey, label, desc, disabled, tip]) => (
                    <button
                      key={modeKey}
                      type="button"
                      className={`mode-card-btn ${currentProxyMode === modeKey ? 'active' : ''}`}
                      disabled={!canOperate || disabled}
                      title={tip}
                      onClick={() => void runAction(`切换${label}`, () => window.kiri.setProxyMode(modeKey))}
                    >
                      <div className="mode-card-top">
                        <span>{label}</span>
                        {currentProxyMode === modeKey && (
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
                            <path
                              d="M5 13l4 4L19 7"
                              stroke="currentColor"
                              strokeWidth="2.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )}
                      </div>
                      <span className="mode-card-desc">{desc}</span>
                    </button>
                  ))}
                </div>
              </section>

              {/* Lower 2-Column Controls */}
              <div className="overview-grid">
                <section className="card">
                  <div className="card-head">
                    <div>
                      <div className="card-title">流量接管方式</div>
                      <div className="card-hint">日常轻量开系统代理（免管理员）；全机接管开 TUN。</div>
                    </div>
                  </div>

                  <div className="switch-item">
                    <div>
                      <div className="switch-title">
                        <span>系统代理</span>
                        {snap?.systemProxy.ownedByKiri && <span className="pill ok">已接管</span>}
                        {snap?.systemProxy.enabled && !snap.systemProxy.ownedByKiri && (
                          <span className="pill warn">外部占用</span>
                        )}
                      </div>
                      <div className="switch-desc">
                        {snap?.systemProxy.ownedByKiri
                          ? `浏览器等应用正经 127.0.0.1:${snap.ports.publicPort} 访问`
                          : snap?.systemProxy.enabled
                            ? `当前为 ${snap.systemProxy.server || '其他代理'}，开启将切换为 Kiri`
                            : '免管理员权限，接管浏览器等支持系统代理的应用'}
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
                          void runAction(next ? '开启系统代理' : '关闭系统代理', () =>
                            window.kiri.setSystemProxy(next),
                          );
                        }
                      }}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="switch-item">
                    <div>
                      <div className="switch-title">
                        <span>TUN 模式</span>
                        {tunEnabled && snap?.network.tunUp && <span className="pill ok">运行中</span>}
                        {tunEnabled && snap?.network.otherTun && (
                          <span className="pill warn">冲突：{snap.network.otherTun}</span>
                        )}
                      </div>
                      <div className="switch-desc">
                        {tunEnabled
                          ? '全机透明接管（浏览器、终端、AI 工具与游戏）；首次开启自动提权一次'
                          : '已关闭（可与其他 TUN 共存，且普通权限直接启停服务）'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={tunEnabled}
                      className={`toggle-switch ${tunEnabled ? 'on' : ''}`}
                      disabled={!canOperate}
                      onClick={() => {
                        const next = !tunEnabled;
                        if (isServiceRunning) {
                          askConfirm(
                            next
                              ? '开启 TUN 模式将重启服务并接管全机流量（首次需授权一次）。继续？'
                              : '关闭 TUN 模式将切换为纯本地代理模式（仅 127.0.0.1:8799）。继续？',
                            () =>
                              void runAction(next ? '开启 TUN 模式' : '关闭 TUN 模式', () =>
                                window.kiri.setTunEnabled(next),
                              ),
                            true,
                          );
                        } else {
                          void runAction(next ? '开启 TUN 模式' : '关闭 TUN 模式', () =>
                            window.kiri.setTunEnabled(next),
                          );
                        }
                      }}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>
                </section>

                <section className="card">
                  <div className="card-head">
                    <div>
                      <div className="card-title">线路与规则概览</div>
                      <div className="card-hint">点击任意卡片快速跳转到对应配置页。</div>
                    </div>
                  </div>

                  <div className="stat-tiles">
                    <button type="button" className="stat-tile" onClick={() => setTab('upstreams')}>
                      <div className="stat-tile-label">国外订阅节点</div>
                      <div className="stat-tile-value">
                        {snap?.subscription.count ? `${snap.subscription.count} 个可用` : '尚未导入'}
                      </div>
                    </button>
                    <button type="button" className="stat-tile" onClick={() => setTab('upstreams')}>
                      <div className="stat-tile-label">国内代理（VPS）</div>
                      <div
                        className="stat-tile-value"
                        style={{ color: snap?.mode.domesticConfigured ? 'var(--emerald)' : 'var(--amber)' }}
                      >
                        {snap?.mode.domesticConfigured ? '已配置' : '去配置 →'}
                      </div>
                    </button>
                    <button type="button" className="stat-tile" onClick={() => setTab('rules')}>
                      <div className="stat-tile-label">直连域名名单</div>
                      <div className="stat-tile-value">{snap?.mode.directDomains ?? 0} 条</div>
                    </button>
                    <button type="button" className="stat-tile" onClick={() => setTab('rules')}>
                      <div className="stat-tile-label">国外分流名单</div>
                      <div className="stat-tile-value">{snap?.mode.foreignDomains ?? 0} 条</div>
                    </button>
                  </div>

                  <div className="divider" />

                  <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>开机自启</div>
                      <div className="card-hint">
                        {snap?.autostart.installed ? `状态：${snap.autostart.state || '已注册'}` : '未注册'}
                      </div>
                    </div>
                    <div className="row-gap">
                      <button
                        className="btn btn-secondary sm"
                        disabled={!canOperate}
                        onClick={() => void runAction('启用开机自启', () => window.kiri.enableAutostart())}
                      >
                        启用
                      </button>
                      <button
                        className="btn btn-danger sm"
                        disabled={!canOperate}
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
                      {snap?.helper.installed && (
                        <button
                          className="btn btn-ghost sm"
                          disabled={!canOperate}
                          title="移除后台提权计划任务 KiriHelper"
                          onClick={() =>
                            askConfirm(
                              '移除后台提权服务后，下次开启 TUN 时会再次弹出一次授权确认。继续？',
                              () => void runAction('卸载后台提权', () => window.kiri.uninstallHelperService()),
                              true,
                            )
                          }
                        >
                          卸载提权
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
              <div className="pinned-node-card">
                <div className="row-gap" style={{ minWidth: 0 }}>
                  <span className="dot ok" />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>当前国外节点</span>
                  <strong style={{ fontSize: 14, color: 'var(--text-primary)' }}>{activeNodeName}</strong>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }} title={snap?.node.reasons}>
                  {activeNodeDetail}
                </span>
              </div>

              <div className="toolbar-row">
                <div className="row-gap" style={{ flex: 1, minWidth: 260 }}>
                  <select
                    className="select"
                    style={{ width: 180 }}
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
                    style={{ flex: 1 }}
                    placeholder="搜索节点名称、标签或地区…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>

                <div className="row-gap">
                  <button
                    className="btn btn-secondary sm"
                    disabled={!canOperate || testingNodes || visibleNodes.length === 0}
                    onClick={() => void runDelayTests(visibleNodes)}
                  >
                    测试延迟 ({visibleNodes.length})
                  </button>
                  {testingNodes && (
                    <button
                      className="btn btn-danger sm"
                      onClick={() => {
                        cancelTestRef.current = true;
                      }}
                    >
                      停止测试
                    </button>
                  )}
                </div>
              </div>

              <div className="table-wrap">
                <table className="node-table">
                  <thead>
                    <tr>
                      <th style={{ width: 52, textAlign: 'center' }}>状态</th>
                      <th>节点名称</th>
                      <th style={{ width: 120 }}>地区</th>
                      <th style={{ width: 120 }}>标签</th>
                      <th style={{ width: 100 }}>延迟</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleNodes.length === 0 ? (
                      <tr>
                        <td colSpan={5} style={{ textAlign: 'center', padding: 36, color: 'var(--text-muted)' }}>
                          暂无可展示节点，请先前往「线路配置」导入订阅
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
                          delayClass = d.delayMs <= 160 ? 'delay-fast' : d.delayMs <= 360 ? 'delay-mid' : 'delay-err';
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
                            <td style={{ textAlign: 'center' }}>{isCurr && <span className="dot accent" />}</td>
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

              <div className="bottom-bar-card">
                <div className="radio-group">
                  <label className="radio-label">
                    <input type="radio" checked={nodeMode === 'auto'} onChange={() => setNodeMode('auto')} />
                    <span>自动选线</span>
                  </label>
                  <label className="radio-label">
                    <input type="radio" checked={nodeMode === 'manual'} onChange={() => setNodeMode('manual')} />
                    <span>手动固定</span>
                  </label>
                  {nodeMode === 'auto' && (
                    <>
                      <span className="v-sep" />
                      <label className="radio-label">
                        <input type="radio" checked={autoScope === 'regions'} onChange={() => setAutoScope('regions')} />
                        <span>地区池</span>
                      </label>
                      <label className="radio-label">
                        <input type="radio" checked={autoScope === 'all'} onChange={() => setAutoScope('all')} />
                        <span>全部节点</span>
                      </label>
                    </>
                  )}
                </div>

                {nodeMode === 'auto' ? (
                  <div className="row-gap">
                    <label className="radio-label">
                      <input type="checkbox" checked={scanNow} onChange={(e) => setScanNow(e.target.checked)} />
                      <span>立即扫描测速</span>
                    </label>
                    <button
                      className="btn btn-primary sm"
                      disabled={!canOperate}
                      onClick={() => {
                        const exec = () =>
                          void runAction('应用自动选择', () => window.kiri.applyAutoSelection(autoScope, scanNow));
                        if (scanNow) {
                          askConfirm('应用前扫描会逐个探测候选节点，可能需要数十秒。继续？', exec);
                        } else {
                          exec();
                        }
                      }}
                    >
                      应用自动策略
                    </button>
                  </div>
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    直接点击上方表格中的任意节点行即可立即切换并固定
                  </span>
                )}
              </div>
            </div>
          )}

          {tab === 'upstreams' && (
            <div className="upstreams-stack">
              {/* Card 1: Foreign Subscription */}
              <section className="card">
                <div className="card-head">
                  <div>
                    <div className="card-title">国外代理（订阅节点）</div>
                    <div className="card-hint">导入兼容的 Trojan 订阅地址；地址仅保存在本机，界面与日志不展示原文。</div>
                  </div>
                  <span className={`pill ${(snap?.subscription.count ?? 0) > 0 ? 'ok' : 'warn'}`}>
                    {(snap?.subscription.count ?? 0) > 0 ? `${snap!.subscription.count} 个节点` : '未导入'}
                  </span>
                </div>

                <div className="row-gap">
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="粘贴订阅地址（https://…）"
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={!canOperate || !importUrl.trim()}
                    onClick={handleImportSubscription}
                  >
                    导入订阅
                  </button>
                </div>

                {snap?.subscription.urlConfigured && (
                  <div className="sub-summary">
                    <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <div style={{ fontSize: 14, fontWeight: 600 }}>{snap.subscription.name}</div>
                        <div className="card-hint" style={{ marginTop: 3 }}>
                          可用节点：{snap.subscription.count} 个
                          {snap.subscription.updatedAt ? ` · 更新于 ${formatTimeShort(snap.subscription.updatedAt)}` : ''}
                        </div>
                      </div>
                      <button
                        className="btn btn-secondary sm"
                        disabled={!canOperate}
                        onClick={() =>
                          askConfirm('强制刷新订阅会重新拉取最新节点列表。继续？', () =>
                            void runAction('强制刷新订阅', () => window.kiri.refreshSubscription()),
                          )
                        }
                      >
                        强制刷新
                      </button>
                    </div>

                    {snap.subscription.totalBytes !== null && (
                      <div style={{ marginTop: 12 }}>
                        <div className="row-gap" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            已用 {formatBytes(snap.subscription.usedBytes)} / 总量 {formatBytes(snap.subscription.totalBytes)}
                          </span>
                          <span style={{ fontWeight: 600, color: 'var(--accent)' }}>{trafficPercent ?? 0}%</span>
                        </div>
                        <div className="traffic-bar-track">
                          <div className="traffic-bar-fill" style={{ width: `${trafficPercent ?? 0}%` }} />
                        </div>
                      </div>
                    )}

                    {snap.subscription.ok === false && (
                      <div style={{ marginTop: 10, color: 'var(--rose)', fontSize: 12 }}>
                        上次刷新失败：{snap.subscription.error || '请点击「强制刷新」重试'}
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Card 2: Domestic VPS Upstream */}
              <section className="card">
                <div className="card-head">
                  <div>
                    <div className="card-title">国内代理（DomesticUpstream）</div>
                    <div className="card-hint">
                      配置单条 sing-box 出站对象（支持直接粘贴 <code>{`"DomesticUpstream": { ... }`}</code>，自动识别去壳）。
                    </div>
                  </div>
                  <div className="row-gap">
                    {domesticSummary ? (
                      <span className="pill ok">{domesticSummary}</span>
                    ) : (
                      <span className="pill warn">未配置</span>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary sm"
                      disabled={!canOperate}
                      onClick={handleFormatDomestic}
                    >
                      格式化
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary sm"
                      disabled={!canOperate}
                      onClick={handleTestDomestic}
                    >
                      测试连通性
                    </button>
                  </div>
                </div>

                <textarea
                  className="textarea"
                  rows={11}
                  spellCheck={false}
                  value={domesticText}
                  onChange={(e) => setDomesticText(e.target.value)}
                  placeholder={'粘贴 VLESS / Trojan / Shadowsocks 单条出站 JSON，例如：\n{\n  "type": "vless",\n  "server": "1.2.3.4",\n  "server_port": 443,\n  "uuid": "..."\n}'}
                />

                <div className="row-gap" style={{ justifyContent: 'space-between', marginTop: 14 }}>
                  <span style={{ fontSize: 12, color: isDomesticDirty ? 'var(--amber)' : 'var(--text-muted)' }}>
                    {isDomesticDirty ? '国内代理配置有未保存的修改' : '已与本地配置同步'}
                  </span>
                  <div className="row-gap">
                    <button
                      className="btn btn-ghost sm"
                      disabled={!canOperate || !domesticText.trim()}
                      onClick={() => setDomesticText('')}
                    >
                      清空
                    </button>
                    <button
                      className="btn btn-secondary sm"
                      disabled={!canOperate || !isDomesticDirty}
                      onClick={() => setDomesticText(savedDomesticText)}
                    >
                      撤销
                    </button>
                    <button
                      className="btn btn-secondary"
                      disabled={!canOperate || !isDomesticDirty}
                      onClick={() => void handleSaveDomestic(false)}
                    >
                      保存配置
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={!canOperate}
                      onClick={() => void handleSaveDomestic(true)}
                    >
                      保存并应用
                    </button>
                  </div>
                </div>
              </section>
            </div>
          )}

          {tab === 'rules' && (
            <div className="rules-page">
              <div className="flow-strip">
                <strong style={{ color: 'var(--text-primary)' }}>三路分流顺序：</strong>
                <span className="pill ok">直连域名 / 内网 → 物理网卡直连</span>
                <span>→</span>
                <span className="pill accent">国外分流域名 → 国外订阅节点</span>
                <span>→</span>
                <span className="pill">{snap?.mode.domesticConfigured ? '其余域名 → 国内代理兜底' : '其余域名 → 默认直连'}</span>
              </div>

              <div className="rules-columns">
                <div className="rule-pane">
                  <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                    <div className="row-gap">
                      <span className="dot ok" />
                      <strong style={{ fontSize: 13.5 }}>直连域名</strong>
                      <span className="pill ok">DirectDomains</span>
                    </div>
                    <span className="card-hint">共 {countActiveLines(directText)} 条</span>
                  </div>
                  <div className="card-hint" style={{ marginTop: 4 }}>
                    每行一个域名后缀（如 <code>qq.com</code>），空行与 <code>#</code> 注释自动忽略。
                  </div>
                  <textarea
                    className="textarea"
                    spellCheck={false}
                    value={directText}
                    onChange={(e) => setDirectText(e.target.value)}
                    placeholder={'每行一个域名后缀，例如：\nqq.com\nbilibili.com\nbaidu.com'}
                  />
                </div>

                <div className="rule-pane">
                  <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                    <div className="row-gap">
                      <span className="dot accent" />
                      <strong style={{ fontSize: 13.5 }}>国外分流域名</strong>
                      <span className="pill accent">ForeignDomains</span>
                    </div>
                    <span className="card-hint">共 {countActiveLines(foreignText)} 条</span>
                  </div>
                  <div className="card-hint" style={{ marginTop: 4 }}>
                    命中后缀将走国外订阅节点并使用远程 DNS 防污染。
                  </div>
                  <textarea
                    className="textarea"
                    spellCheck={false}
                    value={foreignText}
                    onChange={(e) => setForeignText(e.target.value)}
                    placeholder={'每行一个域名后缀，例如：\ngoogle.com\ngithub.com\nchatgpt.com'}
                  />
                </div>
              </div>

              <div className="bottom-bar-card">
                <span style={{ fontSize: 12, color: isRulesDirty ? 'var(--amber)' : 'var(--text-muted)' }}>
                  {isRulesDirty ? '分流名单有未保存的修改' : '已与本地配置同步'}
                </span>
                <div className="row-gap">
                  <button
                    className="btn btn-secondary"
                    disabled={!canOperate || !isRulesDirty}
                    onClick={() => {
                      setDirectText(savedDirectText);
                      setForeignText(savedForeignText);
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
                    disabled={!canOperate}
                    onClick={() => void handleSaveRules(true)}
                  >
                    保存并应用
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {showToast && statusMessage && (
          <div className={`toast-bar ${statusIsError ? 'error' : ''}`}>
            <span>{statusMessage}</span>
            {isBusy && (
              <div className="progress-track">
                <div className="progress-fill" />
              </div>
            )}
          </div>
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
  if (tab === 'overview') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
        <rect x="3.5" y="3.5" width="7" height="7" rx="2" stroke="currentColor" strokeWidth="1.8" />
        <rect x="13.5" y="3.5" width="7" height="7" rx="2" stroke="currentColor" strokeWidth="1.8" />
        <rect x="3.5" y="13.5" width="7" height="7" rx="2" stroke="currentColor" strokeWidth="1.8" />
        <rect x="13.5" y="13.5" width="7" height="7" rx="2" stroke="currentColor" strokeWidth="1.8" />
      </svg>
    );
  }
  if (tab === 'nodes') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.8" />
        <path
          d="M3.8 12h16.4M12 3.5c2.6 2.5 2.6 14.5 0 17M12 3.5c-2.6 2.5-2.6 14.5 0 17"
          stroke="currentColor"
          strokeWidth="1.6"
        />
      </svg>
    );
  }
  if (tab === 'upstreams') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
        <path
          d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h12M20 17h0"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle cx="16" cy="7" r="2" stroke="currentColor" strokeWidth="1.8" />
        <circle cx="10" cy="12" r="2" stroke="currentColor" strokeWidth="1.8" />
        <circle cx="18" cy="17" r="2" stroke="currentColor" strokeWidth="1.8" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
      <path d="M4 6h16l-6 7v5l-4 2v-7L4 6z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}
