import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import kiriIconUrl from './kiri-icon.png';
import {
  countActiveLines,
  normalizeSingleDomain,
  parseDomesticUpstreamJson,
  parseDomainLines,
  parseRuleBundleImport,
  serializeRuleBundle,
} from '../shared/domains';
import {
  buildDomesticOutbound,
  DOMESTIC_PROTOCOLS,
  DomesticFormErrors,
  DomesticFormState,
  emptyDomesticForm,
  parseDomesticForm,
  SHADOWSOCKS_METHODS,
} from '../shared/domestic-form';
import {
  ActionResponse,
  AppInfo,
  AppUpdateState,
  DashboardSnapshot,
  DefaultRoute,
  KiriApi,
  NodeDelayResult,
  ProxyMode,
  VirtualLanSettings,
  VirtualLanTransport,
} from '../shared/types';
import { formatUpdateSettingsSummary } from '../shared/update-view';
import {
  defaultVirtualLanProxyPort,
  formatVirtualLanRoute,
  formatVirtualLanTransportLabel,
  virtualLanConfigEquals,
} from '../shared/virtual-lan-view';
import {
  applyDelayResults,
  cancelPendingDelayTargets,
  isQueuedDelayResult,
  markDelayTargetsTesting,
  mergeCachedNodeDelays,
  queueDelayTargets,
} from './node-delay-test-state';

declare global {
  interface Window {
    kiri: KiriApi;
  }
}

type TabKey = 'overview' | 'nodes' | 'upstreams' | 'rules';

const PAGE_META: Record<TabKey, { title: string }> = {
  overview: { title: '概览' },
  nodes: { title: '节点' },
  upstreams: { title: '线路配置' },
  rules: { title: '分流规则' },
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

function formatTestTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function formatDefaultRoute(route: DefaultRoute | string | undefined): string {
  switch (String(route || '').toLowerCase()) {
    case 'domestic':
      return '国内代理';
    case 'foreign':
      return '海外代理';
    case 'geoip':
      return 'GeoIP';
    default:
      return '直连';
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
      return '海外代理';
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
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
}

interface RuleError {
  message: string;
  line?: number;
}

type RuleField = 'direct' | 'domestic' | 'foreign';
type RuleErrors = Partial<Record<RuleField, RuleError>>;

function toRuleError(error: string | undefined): RuleError {
  const message = error || '名单格式无效';
  const match = message.match(/第\s*(\d+)\s*行/);
  return { message, line: match ? Number(match[1]) : undefined };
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
  const dismissedStatusRef = useRef<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  // Nodes page state
  const [nodeMode, setNodeMode] = useState<'auto' | 'manual'>('auto');
  const [autoScope, setAutoScope] = useState<'regions' | 'all'>('regions');
  const [regionFilter, setRegionFilter] = useState('__ALL__');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingTag, setPendingTag] = useState<string | null>(null);
  const [optimisticProxyMode, setOptimisticProxyMode] = useState<ProxyMode | null>(null);
  const [optimisticSystemProxy, setOptimisticSystemProxy] = useState<boolean | null>(null);
  const [optimisticTun, setOptimisticTun] = useState<boolean | null>(null);
  const [tunSwitching, setTunSwitching] = useState(false);
  const tunSwitchTargetRef = useRef<boolean | null>(null);
  const tunSwitchTimerRef = useRef<number | null>(null);
  const [optimisticAutostart, setOptimisticAutostart] = useState<boolean | null>(null);
  const autostartTimerRef = useRef<number | null>(null);
  const [delays, setDelays] = useState<Record<string, NodeDelayResult>>({});
  const [lastDelayTestAt, setLastDelayTestAt] = useState<string | null>(null);
  const [testingNodes, setTestingNodes] = useState(false);
  const [delaySort, setDelaySort] = useState<'none' | 'asc' | 'desc'>('none');
  const [testProgress, setTestProgress] = useState<{
    done: number;
    total: number;
    startedAt: number;
    lastAt: number;
    finished: boolean;
  } | null>(null);
  const [nodeUndo, setNodeUndo] = useState<{ message: string; onUndo: () => void } | null>(null);
  const nodeUndoTimerRef = useRef<number | null>(null);
  const cancelTestRef = useRef(false);
  const testingNodesRef = useRef(false);
  const actionEpochRef = useRef(0);
  const activeActionRef = useRef(false);

  // Upstreams page state (Subscription + Domestic VPS + Virtual LAN)
  const [importUrl, setImportUrl] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [domesticText, setDomesticText] = useState('{}');
  const [savedDomesticText, setSavedDomesticText] = useState('{}');
  const [domesticMode, setDomesticMode] = useState<'form' | 'json'>('form');
  const [domesticForm, setDomesticForm] = useState<DomesticFormState>(emptyDomesticForm);
  const [domesticFieldErrors, setDomesticFieldErrors] = useState<DomesticFormErrors>({});
  const [domesticJsonError, setDomesticJsonError] = useState<string | null>(null);
  const [domesticTest, setDomesticTest] = useState<{
    status: 'testing' | 'ok' | 'error';
    message: string;
  } | null>(null);
  const [showCredential, setShowCredential] = useState(false);
  const [lanConfig, setLanConfig] = useState<VirtualLanSettings | null>(null);
  const [savedLanConfig, setSavedLanConfig] = useState<VirtualLanSettings | null>(null);
  const [showLanSecret, setShowLanSecret] = useState(false);
  const [showLanProxyPassword, setShowLanProxyPassword] = useState(false);
  const [lanTest, setLanTest] = useState<{
    status: 'testing' | 'ok' | 'error';
    message: string;
  } | null>(null);

  // Rules page state (3 whitelists + selectable fallback route)
  const [directText, setDirectText] = useState('');
  const [domesticDomainsText, setDomesticDomainsText] = useState('');
  const [foreignText, setForeignText] = useState('');
  const [defaultRoute, setDefaultRoute] = useState<DefaultRoute>('direct');
  const [savedDirectText, setSavedDirectText] = useState('');
  const [savedDomesticDomainsText, setSavedDomesticDomainsText] = useState('');
  const [savedForeignText, setSavedForeignText] = useState('');
  const [savedDefaultRoute, setSavedDefaultRoute] = useState<DefaultRoute>('direct');
  const [ruleErrors, setRuleErrors] = useState<RuleErrors>({});
  const [ruleSearchQuery, setRuleSearchQuery] = useState('');
  const ruleFileInputRef = useRef<HTMLInputElement | null>(null);
  const editorsInitializedRef = useRef(false);
  const lanConfigRef = useRef<VirtualLanSettings | null>(null);
  const savedLanConfigRef = useRef<VirtualLanSettings | null>(null);
  const refreshRequestSeqRef = useRef(0);
  const directTextRef = useRef(directText);
  const domesticDomainsTextRef = useRef(domesticDomainsText);
  const foreignTextRef = useRef(foreignText);
  const defaultRouteRef = useRef(defaultRoute);
  const domesticTextRef = useRef(domesticText);
  const domesticTestSeqRef = useRef(0);
  const lanTestSeqRef = useRef(0);
  const rulesSaveSeqRef = useRef(0);
  directTextRef.current = directText;
  domesticDomainsTextRef.current = domesticDomainsText;
  foreignTextRef.current = foreignText;
  defaultRouteRef.current = defaultRoute;
  domesticTextRef.current = domesticText;

  useEffect(() => {
    lanConfigRef.current = lanConfig;
  }, [lanConfig]);

  useEffect(() => {
    savedLanConfigRef.current = savedLanConfig;
  }, [savedLanConfig]);

  // 关于信息与软件更新
  const [aboutOpen, setAboutOpen] = useState(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [appInfoError, setAppInfoError] = useState('');
  const [updateState, setUpdateState] = useState<AppUpdateState | null>(null);

  const isBusy = busyAction !== null;
  const tunEnabled = optimisticTun ?? Boolean(snap?.network.tunEnabled);
  const systemProxyOn = optimisticSystemProxy ?? Boolean(snap?.systemProxy.ownedByKiri);
  const canOperate = !isBusy;
  const autostartOn =
    optimisticAutostart ?? Boolean(snap?.autostart.installed && snap.autostart.enabled);
  const isServiceRunning = Boolean(snap?.service.phase === 'running' && snap?.ports.publicOpen);
  const serviceStarting = Boolean(snap?.service.starting) || snap?.service.phase === 'starting';
  const serviceRecovering = snap?.service.phase === 'recovering';
  const serviceInTransition = serviceStarting || serviceRecovering;
  const startupLabel = serviceRecovering ? '恢复中' : '启动中';
  const currentProxyMode = optimisticProxyMode ?? normalizeUiProxyMode(snap?.mode.proxy);
  const updateSummary = formatUpdateSettingsSummary(updateState, appInfo?.version ?? '');

  const isRuleTextsDirty =
    directText !== savedDirectText ||
    domesticDomainsText !== savedDomesticDomainsText ||
    foreignText !== savedForeignText;
  const isRulesDirty = isRuleTextsDirty || defaultRoute !== savedDefaultRoute;
  const isDomesticDirty = domesticText !== savedDomesticText;
  const isLanDirty =
    Boolean(lanConfig && savedLanConfig && !virtualLanConfigEquals(lanConfig, savedLanConfig));
  const lanEnabled = Boolean(snap?.virtualLan?.enabled);
  const lanTransport = lanConfig?.transport ?? 'vless-relay';
  const lanFormDirect = lanTransport === 'direct';
  const lanFormProxy = lanTransport === 'hysteria2' || lanTransport === 'tuic';
  const lanAppliedTransport =
    (savedLanConfig ?? snap?.virtualLan?.config)?.transport ?? 'vless-relay';
  const lanAppliedDirect = lanAppliedTransport === 'direct';
  const lanAppliedNeedsDomestic = lanAppliedTransport === 'vless-relay';
  const sakuraViaDomestic = Boolean(snap?.rules.sakuraViaDomestic);

  const showTransientStatus = useCallback((message: string, isError: boolean) => {
    // 用户已关闭过的同类错误不再被后台轮询反复弹回；有新的用户操作时重置。
    if (isError && dismissedStatusRef.current === message) return;
    if (!isError) dismissedStatusRef.current = null;
    setStatusIsError(isError);
    setStatusMessage(message);
    setStatusVisible(true);
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    // 成功提示自动消失；错误常驻，直到被下一条提示替换或手动关闭。
    if (!isError) {
      statusTimerRef.current = window.setTimeout(() => {
        setStatusVisible(false);
        statusTimerRef.current = null;
      }, 2400);
    }
  }, []);

  const dismissStatus = useCallback(() => {
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    dismissedStatusRef.current = statusIsError ? statusMessage : null;
    setStatusVisible(false);
  }, [statusIsError, statusMessage]);

  const copyText = useCallback(
    async (text: string, successMessage = '已复制。') => {
      try {
        if (!navigator.clipboard) throw new Error('剪贴板不可用');
        await navigator.clipboard.writeText(text);
        showTransientStatus(successMessage, false);
      } catch {
        showTransientStatus('复制失败，请手动选择文本后复制。', true);
      }
    },
    [showTransientStatus],
  );

  const refresh = useCallback(async (forceFull = false): Promise<boolean> => {
    const startEpoch = actionEpochRef.current;
    const requestSeq = refreshRequestSeqRef.current + 1;
    refreshRequestSeqRef.current = requestSeq;
    try {
      const next = await window.kiri.getDashboard(forceFull);
      // Drop stale/out-of-order background poll if a newer request or user action superseded it.
      if (
        requestSeq !== refreshRequestSeqRef.current ||
        startEpoch !== actionEpochRef.current ||
        activeActionRef.current
      ) {
        return false;
      }
      setSnap(next);
      setOptimisticProxyMode((prev) =>
        prev && normalizeUiProxyMode(next.mode.proxy) === prev ? null : prev,
      );
      setOptimisticSystemProxy((prev) =>
        prev === null || next.systemProxy.ownedByKiri === prev ? null : prev,
      );
      setOptimisticTun((prev) => (prev === null || next.network.tunEnabled === prev ? null : prev));
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      setLastUpdated(`更新于 ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`);

      setNodeMode(next.node.selectionMode);
      setAutoScope(next.node.selectionScope);

      if (!editorsInitializedRef.current) {
        const dText = next.rules.directDomains.join('\n');
        const dmText = (next.rules.domesticDomains ?? []).join('\n');
        const fText = next.rules.foreignDomains.join('\n');
        const defRoute: DefaultRoute = next.rules.defaultRoute || 'direct';
        const domObj = next.rules.domesticUpstream || {};
        const domText = Object.keys(domObj).length > 0 ? JSON.stringify(domObj, null, 2) : '';
        setDirectText(dText);
        setDomesticDomainsText(dmText);
        setForeignText(fText);
        setDefaultRoute(defRoute);
        setSavedDirectText(dText);
        setSavedDomesticDomainsText(dmText);
        setSavedForeignText(fText);
        setSavedDefaultRoute(defRoute);
        setDomesticText(domText);
        setSavedDomesticText(domText);
        const domFormRes = parseDomesticForm(domObj);
        if (domFormRes.ok) {
          setDomesticForm(domFormRes.form);
          setDomesticMode('form');
        } else {
          setDomesticForm(emptyDomesticForm());
          setDomesticMode('json');
          setDomesticJsonError(domFormRes.error);
        }
        if (next.virtualLan?.config) {
          lanConfigRef.current = next.virtualLan.config;
          savedLanConfigRef.current = next.virtualLan.config;
          setLanConfig(next.virtualLan.config);
          setSavedLanConfig(next.virtualLan.config);
        }
        editorsInitializedRef.current = true;
      } else if (next.virtualLan?.config) {
        // Keep the form in sync with backend updates such as auto-pinned IPv4,
        // unless the user is in the middle of editing.
        const incoming = next.virtualLan.config;
        const current = lanConfigRef.current;
        const saved = savedLanConfigRef.current;
        const hasUnsavedEdits = Boolean(
          current && saved && !virtualLanConfigEquals(current, saved),
        );
        if (!hasUnsavedEdits) {
          lanConfigRef.current = incoming;
          savedLanConfigRef.current = incoming;
          setLanConfig(incoming);
          setSavedLanConfig(incoming);
        } else {
          if (current && saved && incoming.ipv4 !== saved.ipv4 && current.ipv4 === saved.ipv4) {
            const merged = { ...current, ipv4: incoming.ipv4 };
            lanConfigRef.current = merged;
            setLanConfig(merged);
          }
          savedLanConfigRef.current = incoming;
          setSavedLanConfig(incoming);
        }
      }
      return true;
    } catch (err) {
      showTransientStatus(`刷新状态失败：${err instanceof Error ? err.message : String(err)}`, true);
      return false;
    }
  }, [showTransientStatus]);

  useEffect(() => {
    void refresh(true);
    let tickCount = 0;
    const id = window.setInterval(() => {
      if (activeActionRef.current) return;
      tickCount += 1;
      void refresh(tickCount % 6 === 0);
    }, 5000);
    return () => window.clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    void window.kiri
      .getAppInfo()
      .then(setAppInfo)
      .catch(() => undefined);
    void window.kiri
      .getUpdateState()
      .then((next) => {
        if (next) setUpdateState(next);
      })
      .catch(() => undefined);
    return window.kiri.onUpdateState((next) => {
      setUpdateState(next);
    });
  }, []);

  useEffect(() => window.kiri.onCloseAttempt(() => window.kiri.hideWindow()), []);

  useEffect(
    () => () => {
      if (nodeUndoTimerRef.current !== null) window.clearTimeout(nodeUndoTimerRef.current);
    },
    [],
  );

  const runAction = useCallback(
    async (label: string, fn: () => Promise<ActionResponse>) => {
      dismissedStatusRef.current = null;
      actionEpochRef.current += 1;
      activeActionRef.current = true;
      setBusyAction(label);
      try {
        const res = await fn();
        if (!res.ok) {
          showTransientStatus(res.message, true);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showTransientStatus(`${label}失败：${msg}`, true);
        return { ok: false, message: msg };
      } finally {
        activeActionRef.current = false;
        setBusyAction(null);
        window.setTimeout(() => {
          void refresh(true);
        }, 150);
      }
    },
    [refresh, showTransientStatus],
  );

  const runActionFast = useCallback(
    async (fn: () => Promise<ActionResponse>) => {
      dismissedStatusRef.current = null;
      actionEpochRef.current += 1;
      try {
        const res = await fn();
        if (!res.ok) {
          showTransientStatus(res.message, true);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showTransientStatus(msg, true);
        return { ok: false, message: msg };
      } finally {
        window.setTimeout(() => {
          void refresh(false);
        }, 350);
      }
    },
    [refresh, showTransientStatus],
  );

  const handleAutostartToggle = () => {
    if (!canOperate) return;
    const next = !autostartOn;
    setOptimisticAutostart(next);
    if (autostartTimerRef.current !== null) window.clearTimeout(autostartTimerRef.current);
    autostartTimerRef.current = window.setTimeout(() => {
      autostartTimerRef.current = null;
      setOptimisticAutostart(null);
    }, 15_000);
    void runAction(next ? '启用开机自启' : '关闭开机自启', () =>
      next ? window.kiri.enableAutostart() : window.kiri.disableAutostart(),
    ).then((res) => {
      if (res.ok) return;
      if (autostartTimerRef.current !== null) {
        window.clearTimeout(autostartTimerRef.current);
        autostartTimerRef.current = null;
      }
      setOptimisticAutostart(null);
    });
  };

  const askConfirm = (
    message: string,
    onConfirm: () => void,
    danger = false,
    confirmLabel = '确认继续',
  ) => {
    setConfirmState({ message, onConfirm, danger, confirmLabel });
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

  const sortedNodes = useMemo(() => {
    if (delaySort === 'none') return visibleNodes;
    const delayOf = (node: { tag: string }): number | null => {
      const result = delays[node.tag];
      return result?.status === 'ok' && result.delayMs !== null ? result.delayMs : null;
    };
    return [...visibleNodes].sort((a, b) => {
      const da = delayOf(a);
      const db = delayOf(b);
      if (da === null && db === null) return 0;
      if (da === null) return 1;
      if (db === null) return -1;
      return delaySort === 'asc' ? da - db : db - da;
    });
  }, [visibleNodes, delays, delaySort]);

  const testEtaSeconds = useMemo(() => {
    if (!testProgress || testProgress.done === 0) return null;
    const average = (testProgress.lastAt - testProgress.startedAt) / testProgress.done;
    return Math.max(0, Math.ceil((average * (testProgress.total - testProgress.done)) / 1000));
  }, [testProgress]);

  const runDelayTests = useCallback(async (targets: Array<{ tag: string }>) => {
    if (targets.length === 0 || testingNodesRef.current) return [] as string[];
    testingNodesRef.current = true;
    cancelTestRef.current = false;
    setTestingNodes(true);
    const startedAt = Date.now();
    const targetTags = targets.map((item) => item.tag);
    setTestProgress({ done: 0, total: targets.length, startedAt, lastAt: startedAt, finished: false });
    // Clear stale cached values for this run up front so rows never show an
    // old result and then flip to "testing" when their chunk starts.
    setDelays((prev) => queueDelayTargets(prev, targetTags));

    let index = 0;
    let done = 0;
    const failed: string[] = [];
    const chunkSize = 8;

    while (index < targets.length && !cancelTestRef.current) {
      const chunk = targets.slice(index, index + chunkSize);
      index += chunk.length;
      setDelays((prev) => markDelayTargetsTesting(prev, chunk.map((item) => item.tag)));

      let results: NodeDelayResult[];
      try {
        results = await window.kiri.probeNodeDelays(chunk.map((item) => item.tag));
      } catch {
        results = chunk.map((item) => ({
          tag: item.tag,
          status: 'error',
          delayMs: null,
          hint: '测试失败',
        }));
      }
      if (cancelTestRef.current) break;

      for (const result of results) {
        if (result.status !== 'ok') {
          failed.push(result.tag);
        } else if (result.timestamp) {
          const testedAt = result.timestamp;
          setLastDelayTestAt((prev) => (prev && prev > testedAt ? prev : testedAt));
        }
      }
      done += chunk.length;
      setTestProgress((prev) =>
        prev ? { ...prev, done: Math.min(prev.total, done), lastAt: Date.now() } : prev,
      );
      setDelays((prev) => applyDelayResults(prev, results));
    }

    if (cancelTestRef.current) {
      setDelays((prev) => cancelPendingDelayTargets(prev, targetTags));
      setTestProgress(null);
    } else {
      setTestProgress((prev) =>
        prev ? { ...prev, done: prev.total, lastAt: Date.now(), finished: true } : prev,
      );
    }
    testingNodesRef.current = false;
    setTestingNodes(false);
    return failed;
  }, []);

  // 进入节点页时读取主进程保存的上次成功测速结果，仅填充本次尚未测过的节点。
  useEffect(() => {
    if (tab !== 'nodes') return;
    let cancelled = false;
    void window.kiri
      .getNodeDelays()
      .then((cache) => {
        if (cancelled) return;
        const entries = Object.entries(cache);
        if (entries.length === 0) return;
        let latest: string | null = null;
        for (const [, entry] of entries) {
          if (latest === null || entry.timestamp > latest) latest = entry.timestamp;
        }
        const latestTimestamp = latest;
        if (latestTimestamp !== null) {
          setLastDelayTestAt((prev) => (prev && prev > latestTimestamp ? prev : latestTimestamp));
        }
        setDelays((prev) =>
          mergeCachedNodeDelays(
            prev,
            cache,
            (timestamp) => `上次测试 ${formatTestTimestamp(timestamp)}`,
          ),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tab]);

  const activeNodeTag = pendingTag || snap?.node.tag || null;
  const activeNodeName = useMemo(() => {
    if (pendingTag) {
      return snap?.catalog.nodes.find((n) => n.tag === pendingTag)?.name || pendingTag;
    }
    return snap?.node.name || '未选择节点';
  }, [pendingTag, snap]);

  const nodeDotClass = useMemo(() => {
    if (!snap?.node.tag) return 'muted';
    if (!isServiceRunning) return 'muted';
    const health = String(snap.node.health || '').toLowerCase();
    if (!health) return 'muted';
    if (health === 'healthy' || health === 'ok') return 'ok';
    if (health === 'degraded' || health === 'low') return 'warn';
    return 'danger';
  }, [snap?.node.tag, snap?.node.health, isServiceRunning]);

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

  const showNodeUndo = useCallback((message: string, onUndo: () => void) => {
    if (nodeUndoTimerRef.current !== null) window.clearTimeout(nodeUndoTimerRef.current);
    setNodeUndo({ message, onUndo });
    nodeUndoTimerRef.current = window.setTimeout(() => {
      nodeUndoTimerRef.current = null;
      setNodeUndo(null);
    }, 5000);
  }, []);

  const handleRowSwitch = async (tag: string) => {
    if (!canOperate || tag === activeNodeTag) return;
    const previous = {
      tag: snap?.node.tag || null,
      mode: snap?.node.selectionMode || nodeMode,
      scope: snap?.node.selectionScope || autoScope,
    };
    const targetName = snap?.catalog.nodes.find((n) => n.tag === tag)?.name || tag;
    setPendingTag(tag);
    setNodeMode('manual');
    const res = await runActionFast(() => window.kiri.selectNode(tag));
    setPendingTag(null);
    if (!res.ok || !previous.tag || previous.tag === tag) return;
    showNodeUndo(`已切换到 ${targetName}`, () => {
      if (nodeUndoTimerRef.current !== null) {
        window.clearTimeout(nodeUndoTimerRef.current);
        nodeUndoTimerRef.current = null;
      }
      setNodeUndo(null);
      setNodeMode(previous.mode);
      setAutoScope(previous.scope);
      void runActionFast(() =>
        previous.mode === 'auto'
          ? window.kiri.applyAutoSelection(previous.scope, false)
          : window.kiri.selectNode(previous.tag as string),
      );
    });
  };

  const handleSwitchToAuto = (scope: 'regions' | 'all' = autoScope, scanNow = false) => {
    if (!canOperate) return;
    setNodeMode('auto');
    setAutoScope(scope);
    void runActionFast(() => window.kiri.applyAutoSelection(scope, scanNow));
  };

  const handleSwitchToManual = () => {
    if (!canOperate || (snap?.catalog.nodes.length ?? 0) === 0) return;
    setNodeMode('manual');
    const target = activeNodeTag || snap?.catalog.nodes[0]?.tag;
    if (target) {
      setPendingTag(target);
      void runActionFast(() => window.kiri.selectNode(target)).finally(() => {
        setPendingTag(null);
      });
    }
  };

  const handleImportSubscription = () => {
    const trimmed = importUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      setImportError('请输入以 http:// 或 https:// 开头的订阅地址。');
      return;
    }
    setImportError(null);
    const exec = () => {
      void runAction('导入订阅', () => window.kiri.importSubscription(trimmed)).then((res) => {
        if (res.ok) {
          setImportUrl('');
          setImportError(null);
        } else {
          setImportError(res.message);
        }
      });
    };
    if (snap?.subscription.urlConfigured) {
      askConfirm('导入新订阅会覆盖当前订阅和节点列表，确认覆盖并导入？', exec, true, '覆盖并导入');
    } else {
      exec();
    }
  };

  const clearRuleError = (field: RuleField) => {
    setRuleErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const markRulesSaved = useCallback(
    (
      payload: { direct: string[]; domestic: string[]; foreign: string[]; route: DefaultRoute },
      submitted: { direct: string; domestic: string; foreign: string; route: DefaultRoute },
    ) => {
      const normD = payload.direct.join('\n');
      const normDm = payload.domestic.join('\n');
      const normF = payload.foreign.join('\n');
      setSavedDirectText(normD);
      setSavedDomesticDomainsText(normDm);
      setSavedForeignText(normF);
      setSavedDefaultRoute(payload.route);
      if (
        directTextRef.current === submitted.direct &&
        domesticDomainsTextRef.current === submitted.domestic &&
        foreignTextRef.current === submitted.foreign &&
        defaultRouteRef.current === submitted.route
      ) {
        setDirectText(normD);
        setDomesticDomainsText(normDm);
        setForeignText(normF);
        setDefaultRoute(payload.route);
        setRuleErrors({});
      }
    },
    [],
  );

  const collectRulePayloadFromEditors = useCallback(
    (): {
      payload: { direct: string[]; domestic: string[]; foreign: string[]; route: DefaultRoute };
      submitted: { direct: string; domestic: string; foreign: string; route: DefaultRoute };
    } | null => {
      const submitted = {
        direct: directTextRef.current,
        domestic: domesticDomainsTextRef.current,
        foreign: foreignTextRef.current,
        route: defaultRouteRef.current,
      };
      const directRes = parseDomainLines(submitted.direct, '直连');
      const domesticRes = parseDomainLines(submitted.domestic, '国内代理');
      const foreignRes = parseDomainLines(submitted.foreign, '海外代理');
      const nextErrors: RuleErrors = {};
      if (!directRes.ok) nextErrors.direct = toRuleError(directRes.error);
      if (!domesticRes.ok) nextErrors.domestic = toRuleError(domesticRes.error);
      if (!foreignRes.ok) nextErrors.foreign = toRuleError(foreignRes.error);
      setRuleErrors(nextErrors);
      if (Object.keys(nextErrors).length > 0) return null;
      return {
        payload: {
          direct: directRes.domains,
          domestic: domesticRes.domains,
          foreign: foreignRes.domains,
          route: submitted.route,
        },
        submitted,
      };
    },
    [],
  );

  const persistRules = useCallback(async () => {
    const parsed = collectRulePayloadFromEditors();
    // 名单存在非法行时只做本地校验，不调用后端。
    if (!parsed) return;
    const { payload, submitted } = parsed;
    const saveSeq = rulesSaveSeqRef.current + 1;
    rulesSaveSeqRef.current = saveSeq;

    const res = await runActionFast(() =>
      window.kiri.saveAndApplyRules(
        payload.direct,
        payload.foreign,
        undefined,
        payload.domestic,
        payload.route,
      ),
    );
    if (res.ok && saveSeq === rulesSaveSeqRef.current) {
      markRulesSaved(payload, submitted);
    }
  }, [collectRulePayloadFromEditors, markRulesSaved, runActionFast]);

  useEffect(() => {
    if (!editorsInitializedRef.current || !isRulesDirty) return;
    const timer = window.setTimeout(() => {
      void persistRules();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [directText, domesticDomainsText, foreignText, defaultRoute, isRulesDirty, persistRules]);

  useEffect(() => {
    if (!tunSwitching || tunSwitchTargetRef.current === null || !snap) return;
    const target = tunSwitchTargetRef.current;
    const serviceReady = target ? snap.service.phase === 'running' && snap.ports.publicOpen : true;
    const modeReady = target
      ? snap.network.tunEnabled === true && snap.network.tunUp
      : snap.network.tunEnabled === false && !snap.network.tunUp;
    if (!serviceReady || !modeReady) return;
    tunSwitchTargetRef.current = null;
    if (tunSwitchTimerRef.current !== null) {
      window.clearTimeout(tunSwitchTimerRef.current);
      tunSwitchTimerRef.current = null;
    }
    setOptimisticTun(null);
    setTunSwitching(false);
    void refresh(true);
  }, [snap, tunSwitching, refresh]);

  const handleSelectDefaultRoute = (nextRoute: DefaultRoute) => {
    if (!canOperate || nextRoute === defaultRoute) return;
    if ((nextRoute === 'domestic' || nextRoute === 'geoip') && !snap?.mode.domesticConfigured) return;
    setDefaultRoute(nextRoute);
  };

  const updateDomesticForm = (patch: Partial<DomesticFormState>) => {
    const next = { ...domesticForm, ...patch };
    setDomesticForm(next);
    setDomesticFieldErrors({});
    setDomesticJsonError(null);
    domesticTestSeqRef.current += 1;
    setDomesticTest(null);
    const built = buildDomesticOutbound(next);
    setDomesticText(JSON.stringify(built.value, null, 2));
  };

  const switchDomesticMode = (next: 'form' | 'json') => {
    if (next === domesticMode) return;
    if (next === 'form') {
      const parsed = parseDomesticUpstreamJson(domesticText);
      if (!parsed.ok) {
        setDomesticJsonError(parsed.error || '国内代理 JSON 格式无效');
        return;
      }
      const formRes = parseDomesticForm(parsed.value ?? {});
      if (!formRes.ok) {
        setDomesticJsonError(formRes.error);
        return;
      }
      setDomesticForm(formRes.form);
      setDomesticFieldErrors({});
      setDomesticJsonError(null);
    }
    domesticTestSeqRef.current += 1;
    setDomesticTest(null);
    setDomesticMode(next);
  };

  const collectDomesticOutbound = (): { ok: boolean; value: Record<string, unknown> } => {
    if (domesticMode === 'form') {
      const built = buildDomesticOutbound(domesticForm);
      setDomesticFieldErrors(built.errors);
      setDomesticJsonError(null);
      if (Object.keys(built.errors).length > 0) return { ok: false, value: {} };
      return { ok: true, value: built.value };
    }
    const parsed = parseDomesticUpstreamJson(domesticText);
    if (!parsed.ok) {
      setDomesticJsonError(parsed.error || '国内代理 JSON 格式无效');
      return { ok: false, value: {} };
    }
    setDomesticJsonError(null);
    return { ok: true, value: parsed.value ?? {} };
  };

  const handleSaveDomestic = () => {
    const collected = collectDomesticOutbound();
    if (!collected.ok) return;
    const ruleDraft = collectRulePayloadFromEditors();
    if (!ruleDraft) {
      showTransientStatus('规则名单中有无效域名，请先修正后再应用国内代理。', true);
      return;
    }
    const { payload: currentRules, submitted: submittedRules } = ruleDraft;
    const cleanObj = collected.value;
    const prettyText = Object.keys(cleanObj).length > 0 ? JSON.stringify(cleanObj, null, 2) : '';
    const submittedDomesticText = domesticTextRef.current;

    const execute = () => {
      rulesSaveSeqRef.current += 1;
      void runAction('应用国内代理', () =>
        window.kiri.saveAndApplyRules(
          currentRules.direct,
          currentRules.foreign,
          cleanObj,
          currentRules.domestic,
          currentRules.route,
        ),
      ).then((res) => {
        if (!res.ok) return;
        markRulesSaved(currentRules, submittedRules);
        setSavedDomesticText(prettyText);
        if (domesticTextRef.current === submittedDomesticText) {
          setDomesticText(prettyText);
          setDomesticFieldErrors({});
          setDomesticJsonError(null);
        }
      });
    };

    askConfirm('应用会短暂中断现有连接。继续？', execute, false, '应用');
  };

  const handleToggleSakuraViaDomestic = () => {
    if (!canOperate) return;
    if (!snap?.mode.domesticConfigured) {
      showTransientStatus('请先配置国内代理，再开启「节点经国内代理拨号」。', true);
      return;
    }
    const next = !sakuraViaDomestic;
    const execute = () => {
      const ruleDraft = collectRulePayloadFromEditors();
      if (!ruleDraft) {
        showTransientStatus('规则名单中有无效域名，请先修正后再切换节点拨号方式。', true);
        return;
      }
      const { payload, submitted } = ruleDraft;
      rulesSaveSeqRef.current += 1;
      void runAction(next ? '开启节点经国内代理拨号' : '关闭节点经国内代理拨号', () =>
        window.kiri.saveAndApplyRules(
          payload.direct,
          payload.foreign,
          undefined,
          payload.domestic,
          payload.route,
          next,
        ),
      ).then((res) => {
        if (res.ok) {
          markRulesSaved(payload, submitted);
        }
      });
    };
    askConfirm(
      '切换节点拨号方式会重新加载核心并短暂中断现有连接。继续？',
      execute,
      false,
      next ? '开启' : '关闭',
    );
  };

  const handleTestDomestic = async () => {
    const collected = collectDomesticOutbound();
    if (!collected.ok) return;
    if (Object.keys(collected.value).length === 0) {
      setDomesticTest({ status: 'error', message: '请先填写国内代理配置后再测试。' });
      return;
    }
    const seq = domesticTestSeqRef.current + 1;
    domesticTestSeqRef.current = seq;
    setDomesticTest({ status: 'testing', message: '正在测试连通性…' });
    try {
      const res = await window.kiri.testDomesticUpstream(collected.value);
      if (seq !== domesticTestSeqRef.current) return;
      setDomesticTest({ status: res.ok ? 'ok' : 'error', message: res.message });
    } catch (err) {
      if (seq !== domesticTestSeqRef.current) return;
      setDomesticTest({
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleTestLan = async () => {
    const domestic = snap?.rules.domesticUpstream;
    const appliedLan = savedLanConfigRef.current ?? snap?.virtualLan?.config ?? lanConfigRef.current;
    const appliedTransport = appliedLan?.transport ?? 'vless-relay';
    const directMode = appliedTransport === 'direct';
    const needsDomestic = appliedTransport === 'vless-relay';
    if (
      needsDomestic &&
      (!domestic || !String((domestic as Record<string, unknown>).type || '').trim())
    ) {
      setLanTest({ status: 'error', message: '虚拟局域网依赖国内代理，请先在线路配置中填写。' });
      return;
    }
    const seq = lanTestSeqRef.current + 1;
    lanTestSeqRef.current = seq;
    setLanTest({ status: 'testing', message: '正在测试虚拟局域网…' });
    try {
      const next = await window.kiri.getDashboard(true);
      if (seq !== lanTestSeqRef.current) return;
      const lan = next.virtualLan;
      if (lan.running) {
        const remotePeers = lan.peers.filter((peer) => peer.cost !== 'Local').length;
        setLanTest({
          status: 'ok',
          message: `虚拟局域网已连接${lan.ipv4 ? `（${lan.ipv4}）` : ''}，${
            remotePeers > 0 ? `在线 ${remotePeers} 台其他设备。` : '暂无其他设备在线。'
          }`,
        });
        return;
      }
      if (!lan.enabled) {
        setLanTest({ status: 'error', message: '虚拟局域网未启用，请先在概览页开启。' });
        return;
      }
      if (!needsDomestic) {
        const modeLabel = directMode
          ? '直连模式'
          : appliedTransport === 'hysteria2'
            ? 'Hysteria2 中转'
            : 'TUIC 中转';
        setLanTest({ status: 'ok', message: `虚拟局域网已启用，${modeLabel}暂未连接。` });
        return;
      }
      if (!domestic || !String((domestic as Record<string, unknown>).type || '').trim()) {
        setLanTest({ status: 'error', message: '虚拟局域网依赖国内代理，请先在线路配置中填写。' });
        return;
      }
      const res = await window.kiri.testDomesticUpstream(domestic);
      if (seq !== lanTestSeqRef.current) return;
      if (!res.ok) {
        setLanTest({
          status: 'error',
          message: `虚拟局域网暂未连接，底层链路检查失败：${res.message}`,
        });
        return;
      }
      setLanTest({ status: 'ok', message: '虚拟局域网已启用，暂未连接。' });
    } catch (err) {
      if (seq !== lanTestSeqRef.current) return;
      setLanTest({
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const clearDomestic = () => {
    setDomesticForm(emptyDomesticForm());
    setDomesticText('');
    setDomesticFieldErrors({});
    setDomesticJsonError(null);
    domesticTestSeqRef.current += 1;
    setDomesticTest(null);
  };

  const handleFormatDomestic = () => {
    const domRes = parseDomesticUpstreamJson(domesticText);
    if (!domRes.ok) {
      setDomesticJsonError(domRes.error || '国内代理 JSON 格式无效');
      return;
    }
    const obj = domRes.value ?? {};
    setDomesticText(Object.keys(obj).length > 0 ? JSON.stringify(obj, null, 2) : '');
    setDomesticJsonError(null);
    showTransientStatus('已格式化 JSON。', false);
  };

  const openAbout = () => {
    setAboutOpen(true);
    if (appInfo) return;
    setAppInfoError('');
    void window.kiri
      .getAppInfo()
      .then((info) => {
        setAppInfo(info);
        setAppInfoError('');
      })
      .catch((err) => {
        setAppInfoError(`读取版本信息失败：${err instanceof Error ? err.message : String(err)}`);
      });
  };

  const handleImportAllRules = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const parsed = parseRuleBundleImport(await file.text());
      if (!parsed.ok || !parsed.bundle) {
        showTransientStatus(parsed.error || '导入文件格式不正确。', true);
        return;
      }
      const mergeInto = (currentText: string, incoming: string[]) => {
        if (incoming.length === 0) return { next: currentText, added: 0 };
        const existing = new Set(
          currentText
            .split(/\r?\n/)
            .map((line) => normalizeSingleDomain(line))
            .filter((domain): domain is string => Boolean(domain)),
        );
        const additions = incoming.filter((domain) => !existing.has(domain));
        if (additions.length === 0) return { next: currentText, added: 0 };
        const base = currentText.trimEnd();
        return {
          next: base ? `${base}\n${additions.join('\n')}` : additions.join('\n'),
          added: additions.length,
        };
      };

      const dRes = mergeInto(directText, parsed.bundle.direct);
      const mRes = mergeInto(domesticDomainsText, parsed.bundle.domestic);
      const fRes = mergeInto(foreignText, parsed.bundle.foreign);
      if (dRes.added > 0) {
        setDirectText(dRes.next);
        clearRuleError('direct');
      }
      if (mRes.added > 0) {
        setDomesticDomainsText(mRes.next);
        clearRuleError('domestic');
      }
      if (fRes.added > 0) {
        setForeignText(fRes.next);
        clearRuleError('foreign');
      }
      const totalAdded = dRes.added + mRes.added + fRes.added;
      showTransientStatus(
        totalAdded > 0
          ? `已导入新增 ${totalAdded} 条（直连 +${dRes.added}、国内代理 +${mRes.added}、海外代理 +${fRes.added}）。`
          : '导入的域名均已存在。',
        false,
      );
    } catch (err) {
      showTransientStatus(`读取文件失败：${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const handleExportAllRules = () => {
    const directParsed = parseDomainLines(savedDirectText, '直连');
    if (!directParsed.ok) {
      showTransientStatus(`无法导出：${directParsed.error}`, true);
      return;
    }
    const domesticParsed = parseDomainLines(savedDomesticDomainsText, '国内代理');
    if (!domesticParsed.ok) {
      showTransientStatus(`无法导出：${domesticParsed.error}`, true);
      return;
    }
    const foreignParsed = parseDomainLines(savedForeignText, '海外代理');
    if (!foreignParsed.ok) {
      showTransientStatus(`无法导出：${foreignParsed.error}`, true);
      return;
    }
    const content = serializeRuleBundle({
      direct: directParsed.domains,
      domestic: domesticParsed.domains,
      foreign: foreignParsed.domains,
    });
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'kiri-rules.json';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    const total = directParsed.domains.length + domesticParsed.domains.length + foreignParsed.domains.length;
    showTransientStatus(`已导出全部规则（共 ${total} 条）。`, false);
  };

  const handleCheckUpdates = () => {
    // 用户主动重试时允许再次显示同一错误提示（关闭错误后重试失败不应被吞掉）。
    dismissedStatusRef.current = null;
    void window.kiri
      .checkForUpdates()
      .then((next) => {
        if (!next) return;
        setUpdateState(next);
        if (next.phase === 'error') {
          showTransientStatus(next.message, true);
        }
      })
      .catch((err) => {
        showTransientStatus(`检查更新失败：${err instanceof Error ? err.message : String(err)}`, true);
      });
  };

  const handleOneClickUpdate = () => {
    dismissedStatusRef.current = null;
    void window.kiri
      .startUpdateAndInstall()
      .then((res) => {
        if (!res.ok) {
          showTransientStatus(res.message, true);
        } else if (!updateState?.canAutoUpdate) {
          showTransientStatus(res.message, false);
        }
      })
      .catch((err) => {
        showTransientStatus(`启动更新失败：${err instanceof Error ? err.message : String(err)}`, true);
      });
  };

  const domesticEmpty = domesticText.trim() === '' || domesticText.trim() === '{}';

  const handleToggleLan = async () => {
    const base = savedLanConfigRef.current ?? snap?.virtualLan?.config ?? lanConfigRef.current;
    if (!base) return;
    const nextEnabled = !lanEnabled;
    if (nextEnabled && (!base.networkSecret || base.networkSecret.trim().length < 6)) {
      setTab('upstreams');
      showTransientStatus('请先在线路配置页填写虚拟局域网密钥后再开启。', true);
      return;
    }
    const nextCfg: VirtualLanSettings = { ...base, enabled: nextEnabled };
    const currentBefore = lanConfigRef.current;
    const savedBefore = savedLanConfigRef.current;
    const hasUnsavedEdits = Boolean(
      currentBefore && savedBefore && !virtualLanConfigEquals(currentBefore, savedBefore),
    );
    const res = await runAction(nextEnabled ? '开启虚拟局域网' : '关闭虚拟局域网', () =>
      window.kiri.saveAndApplyVirtualLan(nextCfg),
    );
    if (res.ok) {
      savedLanConfigRef.current = nextCfg;
      setSavedLanConfig(nextCfg);
      if (hasUnsavedEdits && currentBefore) {
        const merged = { ...currentBefore, enabled: nextEnabled };
        lanConfigRef.current = merged;
        setLanConfig(merged);
      } else {
        lanConfigRef.current = nextCfg;
        setLanConfig(nextCfg);
      }
      showTransientStatus(res.message, false);
    }
  };

  const handleSaveLan = async () => {
    if (!lanConfig) return;
    const submitted = lanConfig;
    const res = await runAction('保存并应用虚拟局域网', () =>
      window.kiri.saveAndApplyVirtualLan(submitted),
    );
    if (res.ok) {
      savedLanConfigRef.current = submitted;
      setSavedLanConfig(submitted);
      showTransientStatus(res.message, false);
    }
  };

  const handleSelectLanTransport = (transport: VirtualLanTransport) => {
    if (!lanConfig) return;
    const nextDefaultPort = defaultVirtualLanProxyPort(transport);
    const isDefaultProxyPort =
      lanConfig.proxyPort === defaultVirtualLanProxyPort('hysteria2') ||
      lanConfig.proxyPort === defaultVirtualLanProxyPort('tuic');
    const adoptDefaultPort =
      (transport === 'hysteria2' || transport === 'tuic') &&
      lanConfig.transport !== transport &&
      isDefaultProxyPort &&
      lanConfig.proxyPort !== nextDefaultPort;
    setLanConfig({
      ...lanConfig,
      transport,
      proxyPort: adoptDefaultPort ? nextDefaultPort : lanConfig.proxyPort,
    });
  };

  const showToast = statusVisible && Boolean(statusMessage);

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
              ['upstreams', '线路配置', isDomesticDirty || isLanDirty ? '•' : null],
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
              <span className={`dot ${tunSwitching ? 'warn' : isServiceRunning ? 'ok' : snap?.service.phase === 'blocked' || serviceInTransition ? 'warn' : 'danger'}`} />
              <span>{tunSwitching ? '切换中' : isServiceRunning ? '运行中' : serviceInTransition ? startupLabel : formatPhase(snap?.service.phase || '')}</span>
            </div>
            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{formatProxyMode(currentProxyMode)}</span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {tunEnabled ? 'TUN 模式' : '本地代理'}
          </div>
        </div>
      </aside>

      <main className="main-col">
        <div className="window-drag-strip" aria-hidden="true" />
        <header className="top-bar">
          <div>
            <div className="page-title">{PAGE_META[tab].title}</div>
          </div>
          <div className="top-actions">
            {updateState &&
              (updateState.phase === 'available' ||
                updateState.phase === 'downloading' ||
                updateState.phase === 'downloaded' ||
                updateState.phase === 'installing') && (
                <button
                  type="button"
                  className="pill accent clickable"
                  disabled={updateState.phase === 'downloading' || updateState.phase === 'installing'}
                  onClick={handleOneClickUpdate}
                  title={updateState.message}
                >
                  {updateState.phase === 'downloading'
                    ? `下载 ${updateState.progressPercent ?? 0}%`
                    : updateState.phase === 'installing'
                      ? '安装中'
                      : updateState.phase === 'downloaded'
                        ? '立即安装'
                        : updateState.canAutoUpdate
                          ? updateState.availableVersion
                            ? `更新至 v${updateState.availableVersion}`
                            : '立即更新'
                          : updateState.availableVersion
                            ? `下载 v${updateState.availableVersion}`
                            : '前往下载'}
                </button>
              )}
            <span className="updated-text">{isBusy ? `${busyAction}…` : lastUpdated}</span>
          </div>
        </header>

        {showToast && statusMessage && (
          <div
            className={`inline-notice ${statusIsError ? 'error' : ''}`}
            role={statusIsError ? 'alert' : 'status'}
          >
            <span className="notice-text">{statusMessage}</span>
            {statusIsError && (
              <span className="notice-actions">
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => void copyText(statusMessage, '错误信息已复制。')}
                >
                  复制
                </button>
                <button type="button" className="link-btn" onClick={dismissStatus}>
                  关闭
                </button>
              </span>
            )}
          </div>
        )}

        <div className={`content-wrap ${tab === 'overview' || tab === 'nodes' || tab === 'rules' ? 'no-scroll' : ''}`}>
          {tab === 'overview' && (
            <div className="overview-stack">
              {/* 4-Mode Selector Card */}
              <section className="card">
                <div className="card-head">
                  <div className="card-title">代理模式</div>
                  <button
                    type="button"
                    className="pill accent clickable node-pill"
                    onClick={() => setTab('nodes')}
                    title="查看并切换当前节点"
                    aria-label={`当前节点：${activeNodeName}，前往节点页`}
                  >
                    <span className="node-pill-text">当前节点：{activeNodeName}</span>
                  </button>
                </div>

                <div className="mode-grid" role="radiogroup" aria-label="代理模式">
                  {(
                    [
                      ['Rule', '规则', '按域名自动分流', false, undefined],
                      ['Direct', '直连', '全部直连', false, undefined],
                      [
                        'Domestic',
                        '国内代理',
                        snap?.mode.domesticConfigured ? '全部走国内代理' : '请先在线路配置填写',
                        !snap?.mode.domesticConfigured,
                        !snap?.mode.domesticConfigured ? '请先在「线路配置」中配置国内代理' : undefined,
                      ],
                      [
                        'Foreign',
                        '海外代理',
                        (snap?.subscription.count ?? 0) > 0 ? '全部走海外代理' : '请先在线路配置导入',
                        (snap?.subscription.count ?? 0) === 0,
                        (snap?.subscription.count ?? 0) === 0 ? '请先在「线路配置」中导入订阅' : undefined,
                      ],
                    ] as Array<[ProxyMode, string, string, boolean, string | undefined]>
                  ).map(([modeKey, label, desc, disabled, tip]) => (
                    <button
                      key={modeKey}
                      type="button"
                      role="radio"
                      aria-checked={currentProxyMode === modeKey}
                      className={`mode-card-btn ${currentProxyMode === modeKey ? 'active' : ''}`}
                      disabled={!canOperate || disabled}
                      title={tip}
                      onClick={() => {
                        setOptimisticProxyMode(modeKey);
                        void runActionFast(() => window.kiri.setProxyMode(modeKey)).then((res) => {
                          if (!res.ok) setOptimisticProxyMode(null);
                        });
                      }}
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

              {/* Row 2: Traffic & Connection Controls (2x2 horizontal rows, zero dead vertical space) */}
              <section className="card">
                <div className="card-head">
                  <div className="card-title">流量与连接</div>
                </div>

                <div className="overview-switch-grid">
                  <div className="switch-row-tile">
                    <div className="switch-row-copy">
                      <div className="switch-title">
                        <span>系统代理</span>
                        {systemProxyOn ? (
                          <span className="pill ok">已接管</span>
                        ) : snap?.systemProxy.enabled ? (
                          <span className="pill warn">其他代理</span>
                        ) : (
                          <span className="pill">未开启</span>
                        )}
                      </div>
                      <div className="switch-desc">
                        {systemProxyOn
                          ? '浏览器走本地代理'
                          : snap?.systemProxy.enabled
                            ? `当前为 ${snap.systemProxy.server || '其他软件'}`
                            : '免管理员接管浏览器'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={systemProxyOn}
                      aria-label="系统代理"
                      className={`toggle-switch ${systemProxyOn ? 'on' : ''}`}
                      disabled={!canOperate}
                      onClick={() => {
                        const next = !systemProxyOn;
                        const apply = () => {
                          setOptimisticSystemProxy(next);
                          void runActionFast(() => window.kiri.setSystemProxy(next)).then((res) => {
                            if (!res.ok) setOptimisticSystemProxy(null);
                          });
                        };
                        if (next && snap?.systemProxy.enabled && !snap.systemProxy.ownedByKiri) {
                          askConfirm(
                            `当前系统代理由其他软件设置为 ${snap.systemProxy.server || '未知地址'}，开启 Kiri 系统代理会覆盖它。继续？`,
                            apply,
                          );
                        } else {
                          apply();
                        }
                      }}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="switch-row-tile">
                    <div className="switch-row-copy">
                      <div className="switch-title">
                        <span>TUN 模式</span>
                        {tunEnabled && snap?.network.tunUp ? (
                          <span className="pill ok">运行中</span>
                        ) : tunEnabled && snap?.network.otherTun ? (
                          <span className="pill warn">冲突：{snap.network.otherTun}</span>
                        ) : tunSwitching ? (
                          <span className="pill warn">切换中</span>
                        ) : tunEnabled && (serviceInTransition || isServiceRunning) ? (
                          <span className="pill warn">{isServiceRunning ? '启动中' : startupLabel}</span>
                        ) : tunEnabled ? (
                          <span className="pill">待启动</span>
                        ) : (
                          <span className="pill">未开启</span>
                        )}
                      </div>
                      <div className="switch-desc">全机虚拟网卡透明接管</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={tunEnabled}
                      aria-label="TUN 模式"
                      className={`toggle-switch ${tunEnabled ? 'on' : ''}`}
                      disabled={!canOperate || tunSwitching}
                      onClick={() => {
                        const next = !tunEnabled;
                        setOptimisticTun(next);
                        tunSwitchTargetRef.current = next;
                        setTunSwitching(true);
                        if (tunSwitchTimerRef.current !== null) {
                          window.clearTimeout(tunSwitchTimerRef.current);
                        }
                        tunSwitchTimerRef.current = window.setTimeout(() => {
                          tunSwitchTimerRef.current = null;
                          tunSwitchTargetRef.current = null;
                          setTunSwitching(false);
                          setOptimisticTun(null);
                          showTransientStatus('TUN 切换超时，请稍后重试。', true);
                          void refresh(true);
                        }, 60000);
                        void runActionFast(() => window.kiri.setTunEnabled(next)).then((res) => {
                          if (res.ok) return;
                          tunSwitchTargetRef.current = null;
                          if (tunSwitchTimerRef.current !== null) {
                            window.clearTimeout(tunSwitchTimerRef.current);
                            tunSwitchTimerRef.current = null;
                          }
                          setOptimisticTun(null);
                          setTunSwitching(false);
                        });
                      }}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="switch-row-tile">
                    <div className="switch-row-copy">
                      <div className="switch-title">
                        <span>虚拟局域网</span>
                        {lanEnabled && snap?.virtualLan?.running ? (
                          <span className="pill ok">{snap.virtualLan.ipv4 || '连接中'}</span>
                        ) : lanEnabled && serviceInTransition ? (
                          <span className="pill warn">{startupLabel}</span>
                        ) : lanEnabled && snap?.virtualLan?.error ? (
                          <span className="pill warn">未就绪</span>
                        ) : lanEnabled && isServiceRunning ? (
                          <span className="pill warn">启动中</span>
                        ) : lanEnabled ? (
                          <span className="pill">待启动</span>
                        ) : (
                          <span className="pill">未开启</span>
                        )}
                      </div>
                      <div className="switch-desc">
                        {lanEnabled && snap?.virtualLan?.running
                          ? `${formatVirtualLanTransportLabel(lanAppliedTransport)} · ${snap.virtualLan.peers.length} 台在线`
                          : lanAppliedDirect
                            ? 'EasyTier 直连服务器'
                            : lanAppliedTransport === 'hysteria2'
                              ? 'Hysteria2 中转组网'
                              : lanAppliedTransport === 'tuic'
                                ? 'TUIC 中转组网'
                                : '复用国内 Reality 组网'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={lanEnabled}
                      aria-label="虚拟局域网"
                      className={`toggle-switch ${lanEnabled ? 'on' : ''}`}
                      disabled={
                        !canOperate || (lanAppliedNeedsDomestic && !snap?.mode.domesticConfigured)
                      }
                      title={
                        lanAppliedNeedsDomestic && !snap?.mode.domesticConfigured
                          ? '请先在「线路配置」中配置国内代理'
                          : undefined
                      }
                      onClick={() => void handleToggleLan()}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="switch-row-tile">
                    <div className="switch-row-copy">
                      <div className="switch-title">
                        <span>国外节点拨号</span>
                        <span className={`pill ${sakuraViaDomestic ? 'ok' : ''}`}>
                          {sakuraViaDomestic ? '经国内代理' : '直连'}
                        </span>
                      </div>
                      <div className="switch-desc">
                        {sakuraViaDomestic ? '海外节点先走国内代理' : '海外节点直接连接'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={sakuraViaDomestic}
                      aria-label="节点经国内代理拨号"
                      className={`toggle-switch ${sakuraViaDomestic ? 'on' : ''}`}
                      disabled={!canOperate || !snap?.mode.domesticConfigured}
                      title={!snap?.mode.domesticConfigured ? '请先在「线路配置」中配置国内代理' : undefined}
                      onClick={handleToggleSakuraViaDomestic}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>
                </div>
              </section>

              {/* Row 3: Routes & Rules Summary (4 compact horizontal tiles, zero empty middle space) */}
              <section className="card">
                <div className="card-head">
                  <div className="card-title">线路与规则</div>
                </div>

                <div className="stat-tiles stat-tiles-4">
                  <button
                    type="button"
                    className="stat-tile"
                    onClick={() => setTab('upstreams')}
                    title="前往线路配置"
                    aria-label="海外代理，前往线路配置"
                  >
                    <div className="stat-tile-head">
                      <span className="stat-tile-label">
                        <svg className="stat-tile-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.7" />
                          <path
                            d="M3 12h18M12 3c2.4 2.6 3.6 5.6 3.6 9s-1.2 6.4-3.6 9c-2.4-2.6-3.6-5.6-3.6-9S9.6 5.6 12 3Z"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        海外代理
                      </span>
                    </div>
                    <div className="stat-tile-body">
                      <div
                        className="stat-tile-value"
                        style={snap?.subscription.count ? undefined : { color: 'var(--amber)' }}
                      >
                        {snap?.subscription.count ? `${snap.subscription.count} 个可用` : '未导入'}
                      </div>
                      <div className="stat-tile-hint">
                        <span className="stat-tile-kbps">
                          {snap?.subscription.count ? '订阅节点' : '尚未导入订阅'}
                        </span>
                        {snap?.node.throughputKbps && snap.node.throughputKbps > 0 ? (
                          <span className="stat-tile-kbps">
                            {` · ${Math.round(snap.node.throughputKbps)} KB/s${
                              snap.node.delayMs && snap.node.delayMs > 0
                                ? ` · ${Math.round(snap.node.delayMs)} ms`
                                : ''
                            }`}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="stat-tile"
                    onClick={() => setTab('upstreams')}
                    title="前往线路配置"
                    aria-label="国内代理，前往线路配置"
                  >
                    <div className="stat-tile-head">
                      <span className="stat-tile-label">
                        <svg className="stat-tile-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <rect x="3" y="4.5" width="18" height="6" rx="2" stroke="currentColor" strokeWidth="1.7" />
                          <rect x="3" y="13.5" width="18" height="6" rx="2" stroke="currentColor" strokeWidth="1.7" />
                          <circle cx="7" cy="7.5" r="1" fill="currentColor" />
                          <circle cx="7" cy="16.5" r="1" fill="currentColor" />
                        </svg>
                        国内代理
                      </span>
                    </div>
                    <div className="stat-tile-body">
                      <div
                        className="stat-tile-value"
                        style={{ color: snap?.mode.domesticConfigured ? 'var(--emerald)' : 'var(--amber)' }}
                      >
                        {snap?.mode.domesticConfigured ? '已配置' : '未配置'}
                      </div>
                      <div className="stat-tile-hint">
                        {snap?.mode.domesticConfigured ? '国内代理线路' : '前往线路配置填写'}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="stat-tile"
                    onClick={() => setTab('rules')}
                    title="前往分流规则"
                    aria-label="分流规则，前往分流规则"
                  >
                    <div className="stat-tile-head">
                      <span className="stat-tile-label">
                        <svg className="stat-tile-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <path
                            d="M4 5h16l-6.5 7.5V19L10 20.5v-8L4 5Z"
                            stroke="currentColor"
                            strokeWidth="1.7"
                            strokeLinejoin="round"
                          />
                        </svg>
                        分流规则
                      </span>
                    </div>
                    <div className="stat-tile-body">
                      <div className="stat-tile-split">
                        <span>
                          <b>{snap?.mode.directDomains ?? 0}</b>
                          <small>直连</small>
                        </span>
                        <span>
                          <b>{snap?.mode.domesticDomains ?? 0}</b>
                          <small>国内</small>
                        </span>
                        <span>
                          <b>{snap?.mode.foreignDomains ?? 0}</b>
                          <small>海外</small>
                        </span>
                      </div>
                      <div className="stat-tile-hint">三路域名规则</div>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="stat-tile"
                    onClick={() => setTab('rules')}
                    title="前往分流规则"
                    aria-label="默认兜底，前往分流规则"
                  >
                    <div className="stat-tile-head">
                      <span className="stat-tile-label">
                        <svg className="stat-tile-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <path
                            d="M12 3v18M12 6h7l2 2-2 2h-7M12 13H5l-2 2 2 2h7"
                            stroke="currentColor"
                            strokeWidth="1.7"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        默认兜底
                      </span>
                    </div>
                    <div className="stat-tile-body">
                      <div className="stat-tile-value">{formatDefaultRoute(snap?.mode.defaultRoute)}</div>
                      <div className="stat-tile-hint">未命中规则时</div>
                    </div>
                  </button>
                </div>
              </section>

              <section className="card settings-card">
                <div className="settings-grid-3">
                  <div className="settings-cell">
                    <div className="settings-copy">
                      <div className="settings-title">开机自启</div>
                      <div className="settings-desc">登录后静默启动到托盘，不弹出主窗口</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={autostartOn}
                      aria-label="开机自启"
                      className={`toggle-switch ${autostartOn ? 'on' : ''}`}
                      disabled={!canOperate}
                      onClick={handleAutostartToggle}
                    >
                      <span className="toggle-knob" />
                    </button>
                  </div>

                  <div className="settings-cell">
                    <div className="settings-copy">
                      <div className="settings-title-row">
                        <span className="settings-title">软件更新</span>
                        {updateSummary.badge && (
                          <span className={`pill ${updateSummary.badgeTone ?? ''}`.trim()}>
                            {updateSummary.badge}
                          </span>
                        )}
                      </div>
                      <div className="settings-desc" title={updateSummary.description}>
                        {updateSummary.description}
                      </div>
                    </div>
                    {updateState && (updateState.phase === 'available' || updateState.phase === 'downloaded') ? (
                      <button
                        type="button"
                        className="btn btn-primary sm update-action-btn"
                        onClick={handleOneClickUpdate}
                      >
                        {updateState.phase === 'downloaded'
                          ? '立即安装'
                          : updateState.canAutoUpdate
                            ? '立即更新'
                            : '前往下载'}
                      </button>
                    ) : updateState && (updateState.phase === 'downloading' || updateState.phase === 'installing') ? (
                      <button type="button" className="btn btn-secondary sm update-action-btn" disabled>
                        {updateState.phase === 'installing'
                          ? '安装中'
                          : `${updateState.progressPercent ?? 0}%`}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary sm update-action-btn"
                        disabled={updateState?.phase === 'checking'}
                        onClick={handleCheckUpdates}
                      >
                        {updateState?.phase === 'checking' ? '检查中' : '检查更新'}
                      </button>
                    )}
                  </div>

                  <div className="settings-cell">
                    <div className="settings-copy">
                      <div className="settings-title">关于 Kiri</div>
                      <div className="settings-desc">v{appInfo?.version ?? '—'} · GPL-3.0</div>
                    </div>
                    <button type="button" className="btn btn-secondary sm" onClick={openAbout}>
                      详情
                    </button>
                  </div>
                </div>
                {updateState?.phase === 'downloading' && (
                  <div
                    className="update-progress-track"
                    role="progressbar"
                    aria-valuenow={updateState.progressPercent ?? 0}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className="update-progress-fill"
                      style={{ width: `${Math.max(4, updateState.progressPercent ?? 0)}%` }}
                    />
                  </div>
                )}
              </section>
            </div>
          )}

          {tab === 'nodes' && (
            <div className="nodes-page">
              <div className="pinned-node-card">
                <div className="row-gap" style={{ minWidth: 0 }}>
                  <span className={`dot ${nodeDotClass}`} />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>当前节点</span>
                  <strong style={{ fontSize: 14, color: 'var(--text-primary)' }}>{activeNodeName}</strong>
                  <span className={`pill ${nodeMode === 'manual' ? 'accent' : ''}`}>
                    {nodeMode === 'manual' ? '手动固定' : '自动选线'}
                  </span>
                </div>
                {lastDelayTestAt && (
                  <span className="last-test-line" title={formatTestTimestamp(lastDelayTestAt)}>
                    上次测速 {formatTestTimestamp(lastDelayTestAt)}
                  </span>
                )}
              </div>

              <div className="toolbar-row">
                <div className="row-gap toolbar-filters">
                  <select
                    className="select"
                    style={{ width: 176, flexShrink: 0 }}
                    aria-label="地区筛选"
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
                    style={{ flex: 1, minWidth: 140 }}
                    aria-label="搜索节点"
                    placeholder="搜索节点名称、标签或地区…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>

                <div className="row-gap toolbar-actions">
                  {testProgress && (
                    <span className="test-progress" role="status">
                      {testProgress.finished
                        ? `已测 ${testProgress.total}/${testProgress.total} · 完成`
                        : `已测 ${testProgress.done}/${testProgress.total}${
                            testEtaSeconds !== null ? ` · 剩余 ${testEtaSeconds}s` : ''
                          }`}
                    </span>
                  )}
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
                <div className="node-list-head">
                  <div className="node-head-center">状态</div>
                  <div>节点名称</div>
                  <div>地区</div>
                  <div>标签</div>
                  <div>
                    <button
                      type="button"
                      className="head-sort"
                      aria-label="按延迟排序"
                      onClick={() =>
                        setDelaySort((prev) => (prev === 'none' ? 'asc' : prev === 'asc' ? 'desc' : 'none'))
                      }
                    >
                      <span>延迟</span>
                      <svg
                        className="sort-icon"
                        width="12"
                        height="12"
                        viewBox="0 0 12 12"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M3.5 4.8L6 2.3L8.5 4.8"
                          stroke={delaySort === 'asc' ? 'var(--accent)' : 'currentColor'}
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={delaySort === 'desc' ? 0.35 : delaySort === 'asc' ? 1 : 0.75}
                        />
                        <path
                          d="M3.5 7.2L6 9.7L8.5 7.2"
                          stroke={delaySort === 'desc' ? 'var(--accent)' : 'currentColor'}
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          opacity={delaySort === 'asc' ? 0.35 : delaySort === 'desc' ? 1 : 0.75}
                        />
                      </svg>
                    </button>
                  </div>
                </div>
                <div className="node-list-body">
                  {visibleNodes.length === 0 ? (
                    <div className="node-empty">
                      {(snap?.catalog.nodes.length ?? 0) === 0 ? (
                        <>
                          <span>暂无可展示节点，请先前往「线路配置」导入订阅</span>
                          <button type="button" className="link-btn" onClick={() => setTab('upstreams')}>
                            前往线路配置
                          </button>
                        </>
                      ) : (
                        <span>没有匹配的节点，请调整地区筛选或搜索关键词。</span>
                      )}
                    </div>
                  ) : (
                    sortedNodes.map((n) => {
                      const isCurr = n.tag === activeNodeTag;
                      const d = delays[n.tag];
                      let delayText = '—';
                      let delayClass = 'delay-muted';
                      if (d?.status === 'testing') {
                        delayText = '测试中…';
                        delayClass = 'delay-testing';
                      } else if (isQueuedDelayResult(d)) {
                        delayText = '等待测试…';
                        delayClass = 'delay-muted';
                      } else if (d?.status === 'ok' && d.delayMs !== null) {
                        delayText = `${d.delayMs} ms`;
                        delayClass = d.delayMs <= 160 ? 'delay-fast' : d.delayMs <= 360 ? 'delay-mid' : 'delay-err';
                      } else if (d?.status === 'timeout') {
                        delayText = '超时';
                        delayClass = 'delay-err';
                      } else if (d?.status === 'error') {
                        delayText = '失败';
                        delayClass = 'delay-err';
                      } else if (d?.status === 'untested' && d.hint === '已取消') {
                        delayText = '已取消';
                        delayClass = 'delay-muted';
                      }

                      return (
                        <div
                          key={n.tag}
                          className={`node-list-row ${isCurr ? 'selected' : ''}`}
                          role="button"
                          tabIndex={0}
                          aria-pressed={isCurr}
                          aria-label={isCurr ? `当前节点 ${n.name}` : `切换到 ${n.name}`}
                          onClick={() => void handleRowSwitch(n.tag)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              void handleRowSwitch(n.tag);
                            }
                          }}
                        >
                          <div style={{ textAlign: 'center' }}>{isCurr && <span className="dot accent" />}</div>
                          <div className="node-cell-ellipsis" title={n.name}>{n.name}</div>
                          <div className="node-cell-ellipsis">{n.region}</div>
                          <div className="node-cell-ellipsis" style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}>
                            {n.tag}
                          </div>
                          <div
                            className={delayClass}
                            title={
                              d?.timestamp
                                ? `上次测试 ${formatTestTimestamp(d.timestamp)}`
                                : d?.hint || ''
                            }
                          >
                            {delayText}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="bottom-bar-card">
                <div className="row-gap">
                  <div className="seg-group" role="tablist" aria-label="选线方式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={nodeMode === 'auto'}
                      className={`seg-btn ${nodeMode === 'auto' ? 'active' : ''}`}
                      disabled={!canOperate}
                      onClick={() => handleSwitchToAuto(autoScope, false)}
                    >
                      自动选线
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={nodeMode === 'manual'}
                      className={`seg-btn ${nodeMode === 'manual' ? 'active' : ''}`}
                      disabled={!canOperate || (snap?.catalog.nodes.length ?? 0) === 0}
                      onClick={handleSwitchToManual}
                    >
                      手动固定
                    </button>
                  </div>

                  {nodeMode === 'auto' && (
                    <div className="seg-group" role="tablist" aria-label="自动范围">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={autoScope === 'regions'}
                        className={`seg-btn ${autoScope === 'regions' ? 'active' : ''}`}
                        disabled={!canOperate}
                        onClick={() => handleSwitchToAuto('regions', false)}
                      >
                        地区池
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={autoScope === 'all'}
                        className={`seg-btn ${autoScope === 'all' ? 'active' : ''}`}
                        disabled={!canOperate}
                        onClick={() => handleSwitchToAuto('all', false)}
                      >
                        全部节点
                      </button>
                    </div>
                  )}
                </div>

                {nodeMode === 'auto' && (
                  <button
                    type="button"
                    className="btn btn-primary sm"
                    disabled={!canOperate || (snap?.catalog.nodes.length ?? 0) === 0}
                    onClick={() => handleSwitchToAuto(autoScope, true)}
                  >
                    立即优选
                  </button>
                )}
              </div>
            </div>
          )}

          {tab === 'upstreams' && (
            <div className="upstreams-stack">
              {/* Card 1: Foreign Subscription */}
              <section className="card">
                <div className="card-head">
                  <div className="row-gap">
                    <div className="card-title">海外代理</div>
                    <span className={`pill ${(snap?.subscription.count ?? 0) > 0 ? 'ok' : 'warn'}`}>
                      {(snap?.subscription.count ?? 0) > 0 ? `${snap!.subscription.count} 个节点` : '未导入'}
                    </span>
                  </div>
                </div>

                <div className="row-gap">
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    aria-label="订阅地址"
                    placeholder="粘贴订阅地址"
                    value={importUrl}
                    onChange={(e) => {
                      setImportUrl(e.target.value);
                      setImportError(null);
                    }}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={!canOperate || !importUrl.trim()}
                    onClick={handleImportSubscription}
                  >
                    导入订阅
                  </button>
                </div>
                {importError && (
                  <div className="field-error persistent" role="alert">
                    {importError}
                  </div>
                )}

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
                        onClick={() => void runAction('刷新订阅', () => window.kiri.refreshSubscription())}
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
              <section className="card domestic-card">
                <div className="card-head">
                  <div className="row-gap">
                    <div className="card-title">国内代理</div>
                    {domesticSummary ? (
                      <span className="pill ok">{domesticSummary}</span>
                    ) : (
                      <span className="pill warn">未配置</span>
                    )}
                  </div>
                  <div className="row-gap">
                    <div className="seg-group" role="tablist" aria-label="国内代理编辑模式">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={domesticMode === 'form'}
                        className={`seg-btn ${domesticMode === 'form' ? 'active' : ''}`}
                        onClick={() => switchDomesticMode('form')}
                      >
                        表单
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={domesticMode === 'json'}
                        className={`seg-btn ${domesticMode === 'json' ? 'active' : ''}`}
                        onClick={() => switchDomesticMode('json')}
                      >
                        JSON
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary sm test-action-btn"
                      disabled={!canOperate || domesticTest?.status === 'testing'}
                      onClick={() => void handleTestDomestic()}
                    >
                      {domesticTest?.status === 'testing' ? '测试中…' : '测试连通性'}
                    </button>
                  </div>
                </div>

                {domesticMode === 'form' ? (
                  <div className="domestic-form">
                    <div className="form-grid">
                      <div className="field">
                        <label className="field-label" htmlFor="domestic-protocol">
                          协议
                        </label>
                        <select
                          id="domestic-protocol"
                          className="select"
                          value={domesticForm.protocol}
                          onChange={(e) =>
                            updateDomesticForm({
                              protocol: e.target.value as DomesticFormState['protocol'],
                            })
                          }
                        >
                          {DOMESTIC_PROTOCOLS.map((protocol) => (
                            <option key={protocol.value} value={protocol.value}>
                              {protocol.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="field">
                        <label className="field-label" htmlFor="domestic-server">
                          服务器
                        </label>
                        <input
                          id="domestic-server"
                          className={`input ${domesticFieldErrors.server ? 'input-invalid' : ''}`}
                          value={domesticForm.server}
                          onChange={(e) => updateDomesticForm({ server: e.target.value })}
                          placeholder="IP 或域名"
                          spellCheck={false}
                          aria-invalid={Boolean(domesticFieldErrors.server)}
                          aria-describedby={
                            domesticFieldErrors.server ? 'domestic-server-error' : undefined
                          }
                        />
                        {domesticFieldErrors.server && (
                          <div className="field-error" id="domestic-server-error">
                            {domesticFieldErrors.server}
                          </div>
                        )}
                      </div>

                      <div className="field">
                        <label className="field-label" htmlFor="domestic-port">
                          端口
                        </label>
                        <input
                          id="domestic-port"
                          className={`input ${domesticFieldErrors.serverPort ? 'input-invalid' : ''}`}
                          value={domesticForm.serverPort}
                          onChange={(e) => updateDomesticForm({ serverPort: e.target.value })}
                          placeholder="443"
                          inputMode="numeric"
                          spellCheck={false}
                          aria-invalid={Boolean(domesticFieldErrors.serverPort)}
                          aria-describedby={
                            domesticFieldErrors.serverPort ? 'domestic-port-error' : undefined
                          }
                        />
                        {domesticFieldErrors.serverPort && (
                          <div className="field-error" id="domestic-port-error">
                            {domesticFieldErrors.serverPort}
                          </div>
                        )}
                      </div>

                      <div className="field">
                        <label className="field-label" htmlFor="domestic-credential">
                          {domesticForm.protocol === 'vless' ? 'UUID' : '密码'}
                        </label>
                        <div className="field-control">
                          <input
                            id="domestic-credential"
                            className={`input ${domesticFieldErrors.credential ? 'input-invalid' : ''}`}
                            type={showCredential ? 'text' : 'password'}
                            autoComplete="off"
                            value={domesticForm.credential}
                            onChange={(e) => updateDomesticForm({ credential: e.target.value })}
                            placeholder={domesticForm.protocol === 'vless' ? 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' : '连接密码'}
                            spellCheck={false}
                            aria-invalid={Boolean(domesticFieldErrors.credential)}
                            aria-describedby={
                              domesticFieldErrors.credential ? 'domestic-credential-error' : undefined
                            }
                          />
                          <button
                            type="button"
                            className="input-action"
                            aria-label={`${showCredential ? '隐藏' : '显示'}${
                              domesticForm.protocol === 'vless' ? ' UUID' : '密码'
                            }`}
                            title={`${showCredential ? '隐藏' : '显示'}${
                              domesticForm.protocol === 'vless' ? ' UUID' : '密码'
                            }`}
                            aria-pressed={showCredential}
                            onClick={() => setShowCredential((prev) => !prev)}
                          >
                            {showCredential ? (
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                <path
                                  d="M3 3l18 18M10.6 5.8c.5-.1 1-.2 1.4-.2 6 0 9.5 6.4 9.5 6.4a17.6 17.6 0 0 1-2.8 3.7M6.2 6.9A18 18 0 0 0 2.5 12S6 18.4 12 18.4c1.2 0 2.3-.3 3.4-.7M9.9 9.9a3 3 0 0 0 4.2 4.2"
                                  stroke="currentColor"
                                  strokeWidth="1.8"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            ) : (
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                <path
                                  d="M2.5 12S6 5.6 12 5.6 21.5 12 21.5 12 18 18.4 12 18.4 2.5 12 2.5 12Z"
                                  stroke="currentColor"
                                  strokeWidth="1.8"
                                  strokeLinejoin="round"
                                />
                                <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
                              </svg>
                            )}
                          </button>
                        </div>
                        {domesticFieldErrors.credential && (
                          <div className="field-error" id="domestic-credential-error">
                            {domesticFieldErrors.credential}
                          </div>
                        )}
                      </div>

                      {domesticForm.protocol === 'shadowsocks' && (
                        <div className="field">
                          <label className="field-label" htmlFor="domestic-method">
                            加密方式
                          </label>
                          <select
                            id="domestic-method"
                            className="select"
                            value={domesticForm.method}
                            onChange={(e) => updateDomesticForm({ method: e.target.value })}
                          >
                            {SHADOWSOCKS_METHODS.map((method) => (
                              <option key={method} value={method}>
                                {method}
                              </option>
                            ))}
                            {!SHADOWSOCKS_METHODS.includes(domesticForm.method) && (
                              <option value={domesticForm.method}>{domesticForm.method}</option>
                            )}
                          </select>
                        </div>
                      )}
                    </div>

                    {domesticForm.protocol !== 'shadowsocks' && (
                      <>
                        <div className="form-toggle-row">
                          <div>
                            <div className="settings-title">TLS</div>
                            <div className="card-hint">启用 TLS，并可填写 SNI 或服务器名称。</div>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={domesticForm.tlsEnabled}
                            aria-label="国内代理启用 TLS"
                            className={`toggle-switch ${domesticForm.tlsEnabled ? 'on' : ''}`}
                            onClick={() => updateDomesticForm({ tlsEnabled: !domesticForm.tlsEnabled })}
                          >
                            <span className="toggle-knob" />
                          </button>
                        </div>

                        <div className="form-grid">
                          {domesticForm.tlsEnabled && (
                            <div className="field">
                              <label className="field-label" htmlFor="domestic-sni">
                                SNI / 服务器名称（可选）
                              </label>
                              <input
                                id="domestic-sni"
                                className="input"
                                value={domesticForm.serverName}
                                onChange={(e) => updateDomesticForm({ serverName: e.target.value })}
                                placeholder="留空时使用服务器地址"
                                spellCheck={false}
                              />
                            </div>
                          )}

                          <div className="field">
                            <label className="field-label" htmlFor="domestic-transport">
                              传输方式
                            </label>
                            <select
                              id="domestic-transport"
                              className="select"
                              value={domesticForm.transportType}
                              onChange={(e) => updateDomesticForm({ transportType: e.target.value })}
                            >
                              <option value="tcp">TCP（默认）</option>
                              <option value="ws">WebSocket</option>
                              <option value="grpc">gRPC</option>
                              <option value="http">HTTP</option>
                              {!['tcp', 'ws', 'grpc', 'http'].includes(domesticForm.transportType) && (
                                <option value={domesticForm.transportType}>
                                  {domesticForm.transportType}
                                </option>
                              )}
                            </select>
                          </div>

                          {(domesticForm.transportType === 'ws' ||
                            domesticForm.transportType === 'http') && (
                            <>
                              <div className="field">
                                <label className="field-label" htmlFor="domestic-path">
                                  路径
                                </label>
                                <input
                                  id="domestic-path"
                                  className={`input ${
                                    domesticFieldErrors.transportPath ? 'input-invalid' : ''
                                  }`}
                                  value={domesticForm.transportPath}
                                  onChange={(e) => updateDomesticForm({ transportPath: e.target.value })}
                                  placeholder="/ws"
                                  spellCheck={false}
                                  aria-invalid={Boolean(domesticFieldErrors.transportPath)}
                                  aria-describedby={
                                    domesticFieldErrors.transportPath ? 'domestic-path-error' : undefined
                                  }
                                />
                                {domesticFieldErrors.transportPath && (
                                  <div className="field-error" id="domestic-path-error">
                                    {domesticFieldErrors.transportPath}
                                  </div>
                                )}
                              </div>
                              <div className="field">
                                <label className="field-label" htmlFor="domestic-host">
                                  Host（可选）
                                </label>
                                <input
                                  id="domestic-host"
                                  className="input"
                                  value={domesticForm.transportHost}
                                  onChange={(e) => updateDomesticForm({ transportHost: e.target.value })}
                                  placeholder="cdn.example.com"
                                  spellCheck={false}
                                />
                              </div>
                            </>
                          )}

                          {domesticForm.transportType === 'grpc' && (
                            <div className="field">
                              <label className="field-label" htmlFor="domestic-service">
                                gRPC 服务名（可选）
                              </label>
                              <input
                                id="domestic-service"
                                className="input"
                                value={domesticForm.transportServiceName}
                                onChange={(e) =>
                                  updateDomesticForm({ transportServiceName: e.target.value })
                                }
                                placeholder="grpc-service"
                                spellCheck={false}
                              />
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="domestic-json">
                    <label className="sr-only" htmlFor="domestic-json">
                      国内代理 JSON 配置
                    </label>
                    <textarea
                      id="domestic-json"
                      className="textarea"
                      rows={11}
                      spellCheck={false}
                      value={domesticText}
                      onChange={(e) => {
                        setDomesticText(e.target.value);
                        setDomesticJsonError(null);
                        setDomesticFieldErrors({});
                        domesticTestSeqRef.current += 1;
                        setDomesticTest(null);
                      }}
                      placeholder={
                        '粘贴 VLESS / Trojan / Shadowsocks 单条 JSON 配置，例如：\n{\n  "type": "vless",\n  "server": "1.2.3.4",\n  "server_port": 443,\n  "uuid": "..."\n}'
                      }
                    />
                  </div>
                )}

                {domesticJsonError && (
                  <div className="field-error persistent" role="alert">
                    {domesticJsonError}
                  </div>
                )}

                {domesticTest && (
                  <div
                    className={`test-result ${
                      domesticTest.status === 'ok'
                        ? 'ok'
                        : domesticTest.status === 'error'
                          ? 'error'
                          : ''
                    }`}
                    role="status"
                  >
                    <span
                      className={`dot ${
                        domesticTest.status === 'ok'
                          ? 'ok'
                          : domesticTest.status === 'error'
                            ? 'danger'
                            : 'warn'
                      }`}
                    />
                    <span>{domesticTest.message}</span>
                  </div>
                )}

                <div className="domestic-actions">
                  <span
                    style={{
                      fontSize: 12,
                      color: isDomesticDirty ? 'var(--amber)' : 'var(--text-muted)',
                    }}
                  >
                    {isDomesticDirty ? '有未保存修改' : '已保存'}
                  </span>
                  <div className="row-gap">
                    {domesticMode === 'json' && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={!canOperate}
                        onClick={handleFormatDomestic}
                      >
                        格式化
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={!canOperate || domesticEmpty}
                      onClick={clearDomestic}
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!canOperate || !isDomesticDirty}
                      onClick={() => void handleSaveDomestic()}
                    >
                      应用
                    </button>
                  </div>
                </div>
              </section>

              {/* Card 3: Virtual LAN (EasyTier Stealth Relay over Reality) */}
              {lanConfig && (
                <section className="card">
                  <div className="card-head">
                    <div className="row-gap">
                      <div className="card-title">虚拟局域网</div>
                      {snap?.virtualLan?.running ? (
                        <span className="pill ok">
                          已连接{snap.virtualLan.ipv4 ? ` · ${snap.virtualLan.ipv4}` : ''}
                        </span>
                      ) : lanConfig.enabled ? (
                        <span className="pill warn">等待连接</span>
                      ) : lanConfig.networkSecret.trim().length >= 6 ? (
                        <span className="pill">未启用</span>
                      ) : (
                        <span className="pill warn">未配置</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary sm test-action-btn"
                      disabled={!canOperate || lanTest?.status === 'testing'}
                      onClick={() => void handleTestLan()}
                    >
                      {lanTest?.status === 'testing' ? '测试中…' : '测试连通性'}
                    </button>
                  </div>

                  <div className="card-hint" style={{ marginBottom: 12 }}>
                    {lanFormDirect
                      ? `EasyTier 直连服务器 ${lanConfig.directProtocol.toUpperCase()} 监听，不经 sing-box 与国内代理中转。`
                      : lanFormProxy
                        ? `经本机 lan-relay 通过 ${lanConfig.transport === 'hysteria2' ? 'Hysteria2（QUIC）' : 'TUIC'} 连接服务器，不使用国内代理。`
                        : '经上方「国内代理」通道中转，不暴露额外端口。'}
                  </div>

                  <div className="form-grid">
                    <div className="field" style={{ gridColumn: '1 / -1' }}>
                      <span className="field-label" id="lan-transport-label">
                        传输方式
                      </span>
                      <div
                        className="seg-group"
                        role="tablist"
                        aria-labelledby="lan-transport-label"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={lanConfig.transport === 'vless-relay'}
                          className={`seg-btn ${lanConfig.transport === 'vless-relay' ? 'active' : ''}`}
                          onClick={() => handleSelectLanTransport('vless-relay')}
                        >
                          中转（VLESS）
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={lanFormDirect}
                          className={`seg-btn ${lanFormDirect ? 'active' : ''}`}
                          onClick={() => handleSelectLanTransport('direct')}
                        >
                          直连（EasyTier）
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={lanConfig.transport === 'hysteria2'}
                          className={`seg-btn ${lanConfig.transport === 'hysteria2' ? 'active' : ''}`}
                          onClick={() => handleSelectLanTransport('hysteria2')}
                        >
                          Hysteria2
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={lanConfig.transport === 'tuic'}
                          className={`seg-btn ${lanConfig.transport === 'tuic' ? 'active' : ''}`}
                          onClick={() => handleSelectLanTransport('tuic')}
                        >
                          TUIC
                        </button>
                      </div>
                      <div className="card-hint" style={{ marginTop: 4 }}>
                        {lanFormDirect
                          ? `直连模式绕过 sing-box 与国内代理，需服务器开放 EasyTier ${lanConfig.directProtocol.toUpperCase()} 端口`
                          : lanFormProxy
                            ? `${lanConfig.transport === 'hysteria2' ? 'Hysteria2' : 'TUIC'} 经本机 lan-relay 出站，需服务器开放对应端口并提供 TLS 证书`
                            : '中转模式复用国内代理 VLESS Reality 通道'}
                      </div>
                    </div>
                    {lanFormDirect && (
                      <>
                        <div className="field">
                          <label className="field-label" htmlFor="lan-direct-address">
                            服务器地址
                          </label>
                          <input
                            id="lan-direct-address"
                            className="input"
                            value={lanConfig.directAddress}
                            onChange={(e) =>
                              setLanConfig({ ...lanConfig, directAddress: e.target.value })
                            }
                            placeholder="106.52.205.122"
                            spellCheck={false}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label" htmlFor="lan-direct-port">
                            服务器端口
                          </label>
                          <input
                            id="lan-direct-port"
                            className="input"
                            type="number"
                            min={1024}
                            max={65535}
                            step={1}
                            value={lanConfig.directPort}
                            onChange={(e) => {
                              const port = Number.parseInt(e.target.value, 10);
                              setLanConfig({
                                ...lanConfig,
                                directPort: Number.isFinite(port) ? port : 0,
                              });
                            }}
                            spellCheck={false}
                          />
                        </div>
                      </>
                    )}
                    {lanFormProxy && (
                      <>
                        <div className="field">
                          <label className="field-label" htmlFor="lan-proxy-address">
                            服务器地址
                          </label>
                          <input
                            id="lan-proxy-address"
                            className="input"
                            value={lanConfig.proxyAddress}
                            onChange={(e) =>
                              setLanConfig({ ...lanConfig, proxyAddress: e.target.value })
                            }
                            placeholder="106.52.205.122"
                            spellCheck={false}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label" htmlFor="lan-proxy-port">
                            服务器端口
                          </label>
                          <input
                            id="lan-proxy-port"
                            className="input"
                            type="number"
                            min={1024}
                            max={65535}
                            step={1}
                            value={lanConfig.proxyPort}
                            onChange={(e) => {
                              const port = Number.parseInt(e.target.value, 10);
                              setLanConfig({
                                ...lanConfig,
                                proxyPort: Number.isFinite(port) ? port : 0,
                              });
                            }}
                            placeholder={lanConfig.transport === 'tuic' ? '8443' : '443'}
                            spellCheck={false}
                          />
                        </div>
                        {lanConfig.transport === 'tuic' && (
                          <div className="field">
                            <label className="field-label" htmlFor="lan-proxy-uuid">
                              UUID
                            </label>
                            <input
                              id="lan-proxy-uuid"
                              className="input"
                              value={lanConfig.proxyUuid}
                              onChange={(e) =>
                                setLanConfig({ ...lanConfig, proxyUuid: e.target.value })
                              }
                              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                              spellCheck={false}
                            />
                          </div>
                        )}
                        <div className="field">
                          <label className="field-label" htmlFor="lan-proxy-password">
                            代理密码
                          </label>
                          <div className="field-control">
                            <input
                              id="lan-proxy-password"
                              className="input"
                              type={showLanProxyPassword ? 'text' : 'password'}
                              autoComplete="off"
                              value={lanConfig.proxyPassword}
                              onChange={(e) =>
                                setLanConfig({ ...lanConfig, proxyPassword: e.target.value })
                              }
                              placeholder={
                                lanConfig.transport === 'hysteria2' ? 'Hysteria2 密码' : 'TUIC 密码'
                              }
                              spellCheck={false}
                              aria-label="代理密码"
                            />
                            <button
                              type="button"
                              className="input-action"
                              aria-label={showLanProxyPassword ? '隐藏代理密码' : '显示代理密码'}
                              title={showLanProxyPassword ? '隐藏代理密码' : '显示代理密码'}
                              aria-pressed={showLanProxyPassword}
                              onClick={() => setShowLanProxyPassword((prev) => !prev)}
                            >
                              {showLanProxyPassword ? (
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                  <path
                                    d="M3 3l18 18M10.6 5.8c.5-.1 1-.2 1.4-.2 6 0 9.5 6.4 9.5 6.4a17.6 17.6 0 0 1-2.8 3.7M6.2 6.9A18 18 0 0 0 2.5 12S6 18.4 12 18.4c1.2 0 2.3-.3 3.4-.7M9.9 9.9a3 3 0 0 0 4.2 4.2"
                                    stroke="currentColor"
                                    strokeWidth="1.8"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                              ) : (
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                  <path
                                    d="M2.5 12S6 5.6 12 5.6 21.5 12 21.5 12 18 18.4 12 18.4 2.5 12 2.5 12Z"
                                    stroke="currentColor"
                                    strokeWidth="1.8"
                                    strokeLinejoin="round"
                                  />
                                  <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
                                </svg>
                              )}
                            </button>
                          </div>
                          <div className="card-hint" style={{ marginTop: 4 }}>
                            Hysteria2 与 TUIC 共用此密码
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label" htmlFor="lan-proxy-sni">
                            SNI
                          </label>
                          <input
                            id="lan-proxy-sni"
                            className="input"
                            value={lanConfig.proxySni}
                            onChange={(e) =>
                              setLanConfig({ ...lanConfig, proxySni: e.target.value })
                            }
                            placeholder="www.tencent.com"
                            spellCheck={false}
                          />
                        </div>
                        <div className="field">
                          <span className="field-label" id="lan-proxy-tls-label">
                            TLS 证书校验
                          </span>
                          <div
                            className="seg-group"
                            role="group"
                            aria-labelledby="lan-proxy-tls-label"
                          >
                            <button
                              type="button"
                              aria-pressed={!lanConfig.proxyInsecure}
                              className={`seg-btn ${!lanConfig.proxyInsecure ? 'active' : ''}`}
                              onClick={() =>
                                setLanConfig({ ...lanConfig, proxyInsecure: false })
                              }
                            >
                              校验证书
                            </button>
                            <button
                              type="button"
                              aria-pressed={lanConfig.proxyInsecure}
                              className={`seg-btn ${lanConfig.proxyInsecure ? 'active' : ''}`}
                              onClick={() => setLanConfig({ ...lanConfig, proxyInsecure: true })}
                            >
                              跳过校验（自签）
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                    <div className="field">
                      <label className="field-label" htmlFor="lan-network-name">
                        网络名称
                      </label>
                      <input
                        id="lan-network-name"
                        className="input"
                        value={lanConfig.networkName}
                        onChange={(e) => setLanConfig({ ...lanConfig, networkName: e.target.value })}
                        placeholder="kiri-lan"
                        spellCheck={false}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="lan-network-secret">
                        网络密钥
                      </label>
                      <div className="field-control">
                        <input
                          id="lan-network-secret"
                          className="input"
                          type={showLanSecret ? 'text' : 'password'}
                          autoComplete="off"
                          value={lanConfig.networkSecret}
                          onChange={(e) => setLanConfig({ ...lanConfig, networkSecret: e.target.value })}
                          placeholder="各端点保持一致"
                          spellCheck={false}
                          aria-label="网络密钥"
                        />
                        <button
                          type="button"
                          className="input-action"
                          aria-label={showLanSecret ? '隐藏网络密钥' : '显示网络密钥'}
                          title={showLanSecret ? '隐藏网络密钥' : '显示网络密钥'}
                          aria-pressed={showLanSecret}
                          onClick={() => setShowLanSecret((prev) => !prev)}
                        >
                          {showLanSecret ? (
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                              <path
                                d="M3 3l18 18M10.6 5.8c.5-.1 1-.2 1.4-.2 6 0 9.5 6.4 9.5 6.4a17.6 17.6 0 0 1-2.8 3.7M6.2 6.9A18 18 0 0 0 2.5 12S6 18.4 12 18.4c1.2 0 2.3-.3 3.4-.7M9.9 9.9a3 3 0 0 0 4.2 4.2"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          ) : (
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                              <path
                                d="M2.5 12S6 5.6 12 5.6 21.5 12 21.5 12 18 18.4 12 18.4 2.5 12 2.5 12Z"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinejoin="round"
                              />
                              <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
                            </svg>
                          )}
                        </button>
                      </div>
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="lan-hostname">
                        本机名称
                      </label>
                      <input
                        id="lan-hostname"
                        className="input"
                        value={lanConfig.hostname}
                        onChange={(e) => setLanConfig({ ...lanConfig, hostname: e.target.value })}
                        placeholder="home-pc"
                        spellCheck={false}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor="lan-ipv4">
                        本机虚拟 IP
                      </label>
                      <input
                        id="lan-ipv4"
                        className="input"
                        value={lanConfig.ipv4}
                        onChange={(e) => setLanConfig({ ...lanConfig, ipv4: e.target.value })}
                        placeholder="留空自动固定分配"
                        spellCheck={false}
                      />
                      <div className="card-hint" style={{ marginTop: 4 }}>
                        留空会自动分配并固定，重启后保持不变（也可手动填写）
                      </div>
                    </div>
                  </div>

                  {lanTest && (
                    <div
                      className={`test-result ${
                        lanTest.status === 'ok' ? 'ok' : lanTest.status === 'error' ? 'error' : ''
                      }`}
                      role="status"
                    >
                      <span
                        className={`dot ${
                          lanTest.status === 'ok' ? 'ok' : lanTest.status === 'error' ? 'danger' : 'warn'
                        }`}
                      />
                      <span>{lanTest.message}</span>
                    </div>
                  )}

                  {snap?.virtualLan?.error && (
                    <div style={{ marginTop: 10, color: 'var(--rose)', fontSize: 12 }}>
                      {snap.virtualLan.error}
                    </div>
                  )}

                  {snap?.virtualLan?.peers && snap.virtualLan.peers.length > 0 && (
                    <div className="sub-summary" style={{ marginTop: 12 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
                        在线设备（{snap.virtualLan.peers.length}）
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                        {snap.virtualLan.peers.map((p, i) => {
                          const route = formatVirtualLanRoute(p.cost);
                          const isLocal = p.cost.toLowerCase() === 'local';
                          return (
                            <div
                              key={`${p.ipv4}-${p.hostname}-${i}`}
                              className="row-gap"
                              style={{ justifyContent: 'space-between' }}
                            >
                              <span>
                                <strong style={{ fontFamily: 'Consolas, monospace' }}>{p.ipv4}</strong> · {p.hostname}
                              </span>
                              <span style={{ color: 'var(--text-secondary)' }} title={route.hint ?? undefined}>
                                {isLocal
                                  ? route.label
                                  : `${route.label}${p.latencyMs !== null ? ` · ${p.latencyMs} ms` : ''}`}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="row-gap" style={{ justifyContent: 'space-between', marginTop: 14 }}>
                    <span style={{ fontSize: 12, color: isLanDirty ? 'var(--amber)' : 'var(--text-muted)' }}>
                      {isLanDirty ? '有未保存修改' : '已保存'}
                    </span>
                    <div className="row-gap">
                      <button
                        className="btn btn-secondary"
                        disabled={!canOperate || !isLanDirty || !savedLanConfig}
                        onClick={() => {
                          if (!savedLanConfig) return;
                          lanConfigRef.current = savedLanConfig;
                          setLanConfig(savedLanConfig);
                        }}
                      >
                        撤销
                      </button>
                      <button
                        className="btn btn-primary"
                        disabled={!canOperate || !isLanDirty}
                        onClick={() => void handleSaveLan()}
                      >
                        应用
                      </button>
                    </div>
                  </div>
                </section>
              )}
            </div>
          )}

          {tab === 'rules' && (
            <div className="rules-page">
              <div className="flow-strip">
                <div className="row-gap" style={{ flexShrink: 0 }}>
                  <strong style={{ color: 'var(--text-primary)' }}>未命中兜底</strong>
                  <div className="seg-group" role="tablist" aria-label="默认兜底路由">
                    {(
                      [
                        ['direct', '直连', false, undefined],
                        [
                          'domestic',
                          '国内代理',
                          !snap?.mode.domesticConfigured,
                          !snap?.mode.domesticConfigured ? '请先在「线路配置」填写国内代理' : undefined,
                        ],
                        ['foreign', '海外代理', false, undefined],
                        [
                          'geoip',
                          'GeoIP',
                          !snap?.mode.domesticConfigured,
                          !snap?.mode.domesticConfigured
                            ? '请先在「线路配置」填写国内代理'
                            : '内置离线 GeoIP 库：国内 IP 走国内代理，其余走海外代理',
                        ],
                      ] as Array<[DefaultRoute, string, boolean, string | undefined]>
                    ).map(([routeKey, label, disabled, tip]) => (
                      <button
                        key={routeKey}
                        type="button"
                        role="tab"
                        aria-selected={defaultRoute === routeKey}
                        className={`seg-btn ${defaultRoute === routeKey ? 'active' : ''}`}
                        disabled={!canOperate || disabled}
                        title={tip}
                        onClick={() => handleSelectDefaultRoute(routeKey)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="rules-tools">
                  <div className="rule-search-wrap">
                    <input
                      className="input rule-search"
                      aria-label="搜索分流规则域名"
                      placeholder="搜索域名…"
                      value={ruleSearchQuery}
                      onChange={(e) => setRuleSearchQuery(e.target.value)}
                    />
                    {ruleSearchQuery.length > 0 && (
                      <button
                        type="button"
                        className="rule-search-clear"
                        aria-label="清空搜索"
                        title="清空搜索"
                        onClick={() => setRuleSearchQuery('')}
                      >
                        ×
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary sm rule-tool-btn"
                    onClick={() => ruleFileInputRef.current?.click()}
                  >
                    导入
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary sm rule-tool-btn"
                    onClick={handleExportAllRules}
                  >
                    导出
                  </button>
                  <input
                    ref={ruleFileInputRef}
                    type="file"
                    accept=".json,.txt,.list,application/json,text/plain"
                    className="sr-only"
                    tabIndex={-1}
                    onChange={(e) => void handleImportAllRules(e)}
                  />
                </div>
              </div>

              <div className="rules-columns">
                <RulePane
                  textareaId="rule-direct"
                  label="直连"
                  dotClass="ok"
                  value={directText}
                  searchQuery={ruleSearchQuery}
                  onClearSearch={() => setRuleSearchQuery('')}
                  placeholder={'每行一个域名，例如：\nqq.com\nbilibili.com\nbaidu.com'}
                  error={ruleErrors.direct ?? null}
                  onChange={(next) => {
                    setDirectText(next);
                    clearRuleError('direct');
                  }}
                />

                <RulePane
                  textareaId="rule-domestic"
                  label="国内代理"
                  dotClass="warn"
                  value={domesticDomainsText}
                  searchQuery={ruleSearchQuery}
                  onClearSearch={() => setRuleSearchQuery('')}
                  placeholder={'每行一个域名，例如：\nexample.cn\ninternal.corp'}
                  error={ruleErrors.domestic ?? null}
                  onChange={(next) => {
                    setDomesticDomainsText(next);
                    clearRuleError('domestic');
                  }}
                />

                <RulePane
                  textareaId="rule-foreign"
                  label="海外代理"
                  dotClass="accent"
                  value={foreignText}
                  searchQuery={ruleSearchQuery}
                  onClearSearch={() => setRuleSearchQuery('')}
                  placeholder={'每行一个域名，例如：\ngoogle.com\ngithub.com\nchatgpt.com'}
                  error={ruleErrors.foreign ?? null}
                  onChange={(next) => {
                    setForeignText(next);
                    clearRuleError('foreign');
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </main>

      {nodeUndo && (
        <div className="undo-toast" role="status">
          <span>{nodeUndo.message}</span>
          <button type="button" className="btn btn-secondary sm" onClick={nodeUndo.onUndo}>
            撤销切换
          </button>
        </div>
      )}

      {confirmState && (
        <ModalShell title="确认操作" onClose={() => setConfirmState(null)}>
          <div className="modal-body">{confirmState.message}</div>
          <div className="modal-actions">
            <button className="btn btn-secondary" autoFocus onClick={() => setConfirmState(null)}>
              取消
            </button>
            <button
              className={`btn ${confirmState.danger ? 'btn-danger-solid' : 'btn-primary'}`}
              onClick={() => {
                const fn = confirmState.onConfirm;
                setConfirmState(null);
                fn();
              }}
            >
              {confirmState.confirmLabel || '确认继续'}
            </button>
          </div>
        </ModalShell>
      )}

      {aboutOpen && (
        <ModalShell title="关于 Kiri" onClose={() => setAboutOpen(false)}>
          {appInfoError ? (
            <div className="modal-body">{appInfoError}</div>
          ) : appInfo ? (
            <div className="about-grid">
              <div className="about-row">
                <span>版本</span>
                <strong>{appInfo.version}</strong>
              </div>
              <div className="about-row">
                <span>许可证</span>
                <strong>{appInfo.license}</strong>
              </div>
            </div>
          ) : (
            <div className="modal-body">正在读取版本信息…</div>
          )}
          <div className="modal-actions">
            <button className="btn btn-primary" autoFocus onClick={() => setAboutOpen(false)}>
              关闭
            </button>
          </div>
        </ModalShell>
      )}
    </div>
  );
}

function ModalShell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const boxRef = useRef<HTMLDivElement | null>(null);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = boxRef.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
    );
    if (!focusable || focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={boxRef}
        className="modal-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-title" id={titleId}>
          {title}
        </div>
        {children}
      </div>
    </div>
  );
}

function RulePane({
  textareaId,
  label,
  dotClass,
  value,
  searchQuery,
  onClearSearch,
  placeholder,
  error,
  onChange,
}: {
  textareaId: string;
  label: string;
  dotClass: string;
  value: string;
  searchQuery: string;
  onClearSearch: () => void;
  placeholder: string;
  error: RuleError | null;
  onChange: (next: string) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searching = searchQuery.trim().length > 0;

  const displayValue = useMemo(() => {
    if (!searching) return value;
    const needle = searchQuery.trim().toLowerCase();
    return value
      .split(/\r?\n/)
      .filter((line) => line.trim().toLowerCase().includes(needle))
      .join('\n');
  }, [value, searchQuery, searching]);

  const totalCount = useMemo(() => countActiveLines(value), [value]);
  const matchedCount = useMemo(() => (searching ? countActiveLines(displayValue) : totalCount), [searching, displayValue, totalCount]);

  const locateError = () => {
    if (!error?.line) return;
    const lineIndex = Math.max(0, error.line - 1);
    if (searching) onClearSearch();
    window.setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const lines = value.split(/\r?\n/);
      let start = 0;
      for (let index = 0; index < Math.min(lineIndex, lines.length); index += 1) {
        start += lines[index].length + 1;
      }
      const end = start + (lines[lineIndex]?.length ?? 0);
      textarea.focus();
      textarea.setSelectionRange(start, end);
      textarea.scrollTop = Math.max(0, lineIndex * 20 - textarea.clientHeight / 2);
    }, 30);
  };

  return (
    <div className="rule-pane">
      <div className="rule-pane-head">
        <div className="row-gap" style={{ minWidth: 0 }}>
          <span className={`dot ${dotClass}`} />
          <label className="rule-pane-label" htmlFor={textareaId}>
            {label}
          </label>
        </div>
        <span className="card-hint rule-pane-count">
          {searching ? `${matchedCount}/${totalCount} 条` : `${totalCount} 条`}
        </span>
      </div>

      <textarea
        id={textareaId}
        ref={textareaRef}
        className="textarea"
        spellCheck={false}
        value={displayValue}
        readOnly={searching}
        title={searching ? '搜索过滤中，清空搜索后可编辑' : undefined}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />

      {error && (
        <div className="rule-error" role="alert">
          <span>{error.message}</span>
          {error.line !== undefined && (
            <button type="button" className="link-btn" onClick={locateError}>
              定位
            </button>
          )}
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
