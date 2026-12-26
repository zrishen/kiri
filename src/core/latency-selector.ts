import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { formatLocalIsoTimestamp, readJsonSafe, readTextSafe, writeJsonAtomic } from './atomic-fs';
import { ControllerClient } from './controller-client';
import { recordNodeDelayResult } from './node-delays';
import { probeWarmNodeDelays } from './node-latency-probe';
import { flushSystemDnsCacheAsync } from './network';
import { getConfiguredOutboundTags, openIsolatedProbePool } from './isolated-probes';
import {
  assessRoute,
  backoffSeconds,
  isMeaningfullyBetter,
  pendingDecision,
  policyFromSettings,
  RoutePolicy,
} from './route-policy';
import { loadSettings } from './settings';
import { loadRuntimeOutbounds } from './runtime-outbounds';
import { OutboundsPayload } from './subscription';
import { HEALTH_CHECK_DOWNLOAD_DOMAIN } from '../shared/domains';
import { AUTO_SELECT_PROBE_URL, NODE_DELAY_PROBE_URL } from '../shared/probes';
import { GatewaySettings } from '../shared/types';

// Aligned with SakuraCat's URLTest health check. Plain HTTP avoids an extra
// inner TLS handshake; the probe is made through each node outbound.
const PROBE_URLS = [AUTO_SELECT_PROBE_URL];

const GOOGLE_OK_STATUSES = new Set([200, 401, 403, 404, 429]);
const HEALTH_BYTES = 65536;
const ENTRY_REJECTION_SECONDS = 60;

export interface SelectionStateFile {
  mode: 'auto' | 'manual';
  scope: 'regions' | 'all';
  node: string;
  updated_at?: string;
}

export function loadSelectionState(root: string, settings: Partial<GatewaySettings>): SelectionStateFile {
  let mode: 'auto' | 'manual' = settings.SakuraNodeSelectionMode === 'manual' ? 'manual' : 'auto';
  let scope: 'regions' | 'all' = settings.SakuraAutoScope === 'all' ? 'all' : 'regions';
  let node = String(settings.SakuraManualNode || '').trim();

  const saved = readJsonSafe<Partial<SelectionStateFile> | null>(
    path.join(root, 'state', 'node-selection.json'),
    null,
  );
  if (saved && typeof saved === 'object') {
    if (saved.mode === 'auto' || saved.mode === 'manual') mode = saved.mode;
    if (saved.scope === 'regions' || saved.scope === 'all') scope = saved.scope;
    if (typeof saved.node === 'string' && saved.node.trim()) {
      node = saved.node.trim();
    } else if (mode === 'auto') {
      node = '';
    }
  }
  if (mode === 'manual' && !node) {
    mode = 'auto';
  }
  return { mode, scope, node };
}

export function saveSelectionState(
  root: string,
  mode: 'auto' | 'manual',
  scope: 'regions' | 'all',
  node = '',
): SelectionStateFile {
  const payload: SelectionStateFile = {
    mode,
    scope,
    node,
    updated_at: formatLocalIsoTimestamp(),
  };
  writeJsonAtomic(path.join(root, 'state', 'node-selection.json'), payload);
  return payload;
}

interface HttpsViaProxyResult {
  ok: boolean;
  statusCode: number;
  bytes: number;
  connectMs: number;
  firstByteMs: number;
  totalMs: number;
  effectiveKbps: number;
  bodyKbps: number;
  error?: string;
}

function httpsViaLocalConnectProxy(options: {
  proxyPort: number;
  host: string;
  urlPath: string;
  method?: 'GET' | 'POST';
  body?: string;
  expectedMinBytes?: number;
  timeoutMs?: number;
}): Promise<HttpsViaProxyResult> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 12_000;
  const startNs = process.hrtime.bigint();

  return new Promise((resolve) => {
    let settled = false;
    let rawSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;

    const finish = (res: HttpsViaProxyResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        tlsSocket?.destroy();
      } catch {
        // Ignore
      }
      try {
        rawSocket?.destroy();
      } catch {
        // Ignore
      }
      resolve(res);
    };

    const fail = (errName: string) =>
      finish({
        ok: false,
        statusCode: 0,
        bytes: 0,
        connectMs: 0,
        firstByteMs: 0,
        totalMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e6),
        effectiveKbps: 0,
        bodyKbps: 0,
        error: errName,
      });

    const timer = setTimeout(() => fail('TimeoutError'), timeoutMs);

    const connectReq = http.request({
      host: '127.0.0.1',
      port: options.proxyPort,
      method: 'CONNECT',
      path: `${options.host}:443`,
      agent: false,
    });

    connectReq.once('error', (err) => fail(err.name || 'ConnectError'));
    connectReq.once('connect', (connectRes, socket) => {
      rawSocket = socket;
      if (connectRes.statusCode !== 200) {
        fail(`ProxyConnect_${connectRes.statusCode}`);
        return;
      }
      tlsSocket = tls.connect({
        socket,
        servername: options.host,
      });
      tlsSocket.once('error', (err) => fail(err.name || 'TlsError'));
      tlsSocket.once('secureConnect', () => {
        const connectedNs = process.hrtime.bigint();
        const connectMs = Math.round(Number(connectedNs - startNs) / 1e6);
        let firstByteNs: bigint | null = null;

        const req = https.request(
          {
            host: options.host,
            path: options.urlPath,
            method,
            headers: {
              Host: options.host,
              'User-Agent': 'curl/8.7.1',
              Accept: '*/*',
              Connection: 'close',
              ...(options.body !== undefined
                ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(options.body),
                  }
                : {}),
            },
            createConnection: () => tlsSocket!,
          },
          (res) => {
            let totalBytes = 0;
            res.on('data', (chunk: Buffer) => {
              if (firstByteNs === null) {
                firstByteNs = process.hrtime.bigint();
              }
              totalBytes += chunk.length;
            });
            res.on('end', () => {
              const endNs = process.hrtime.bigint();
              const fbNs = firstByteNs ?? endNs;
              const firstByteMs = Math.max(1, Math.round(Number(fbNs - startNs) / 1e6));
              const totalMs = Math.max(1, Math.round(Number(endNs - startNs) / 1e6));
              const bodyElapsedSec = Math.max(0.001, Number(endNs - fbNs) / 1e9);
              const totalElapsedSec = Math.max(0.001, Number(endNs - startNs) / 1e9);
              const effectiveKbps = Math.round(((totalBytes / 1024) / totalElapsedSec) * 10) / 10;
              const bodyKbps = Math.round(((totalBytes / 1024) / bodyElapsedSec) * 10) / 10;
              const statusCode = res.statusCode ?? 0;
              const minBytes = options.expectedMinBytes ?? 0;
              const ok = statusCode >= 200 && statusCode < 300 && totalBytes >= minBytes;
              finish({
                ok,
                statusCode,
                bytes: totalBytes,
                connectMs,
                firstByteMs,
                totalMs,
                effectiveKbps,
                bodyKbps,
              });
            });
            res.on('error', (err) => fail(err.name || 'ReadError'));
          },
        );
        req.once('error', (err) => fail(err.name || 'RequestError'));
        if (options.body !== undefined) req.write(options.body);
        req.end();
      });
    });
    connectReq.end();
  });
}

function directHttpsCheck(host: string, urlPath: string, expectedMinBytes = 0, timeoutMs = 12_000): Promise<HttpsViaProxyResult> {
  const startNs = process.hrtime.bigint();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: HttpsViaProxyResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          statusCode: 0,
          bytes: 0,
          connectMs: 0,
          firstByteMs: 0,
          totalMs: timeoutMs,
          effectiveKbps: 0,
          bodyKbps: 0,
          error: 'TimeoutError',
        }),
      timeoutMs,
    );

    let firstByteNs: bigint | null = null;
    const req = https.request(
      {
        host,
        port: 443,
        path: urlPath,
        method: 'GET',
        agent: false,
        headers: { 'User-Agent': 'curl/8.7.1', Accept: '*/*', Connection: 'close' },
      },
      (res) => {
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          if (firstByteNs === null) firstByteNs = process.hrtime.bigint();
          totalBytes += chunk.length;
        });
        res.on('end', () => {
          const endNs = process.hrtime.bigint();
          const fbNs = firstByteNs ?? endNs;
          const firstByteMs = Math.max(1, Math.round(Number(fbNs - startNs) / 1e6));
          const totalMs = Math.max(1, Math.round(Number(endNs - startNs) / 1e6));
          const totalSec = Math.max(0.001, Number(endNs - startNs) / 1e9);
          const bodySec = Math.max(0.001, Number(endNs - fbNs) / 1e9);
          const status = res.statusCode ?? 0;
          finish({
            ok: status === 200 && totalBytes >= expectedMinBytes,
            statusCode: status,
            bytes: totalBytes,
            connectMs: firstByteMs,
            firstByteMs,
            totalMs,
            effectiveKbps: Math.round(((totalBytes / 1024) / totalSec) * 10) / 10,
            bodyKbps: Math.round(((totalBytes / 1024) / bodySec) * 10) / 10,
          });
        });
      },
    );
    req.once('error', (err) =>
      finish({
        ok: false,
        statusCode: 0,
        bytes: 0,
        connectMs: 0,
        firstByteMs: 0,
        totalMs: Math.round(Number(process.hrtime.bigint() - startNs) / 1e6),
        effectiveKbps: 0,
        bodyKbps: 0,
        error: err.name,
      }),
    );
    req.end();
  });
}

function medianNum(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface CandidateMember {
  tag: string;
  name: string;
  region: string;
  group: string;
}

export interface EvaluatedCandidate extends CandidateMember {
  delay: number;
  ok: boolean;
  complete: boolean;
  stability: number;
  throughput_kbps: number;
  effective_throughput_kbps: number;
  first_byte_ms: number;
  chatgpt_ok: boolean;
  chatgpt_status: number;
  chatgpt_ms: number;
  google_ok: boolean;
  google_status: number;
  google_ms: number;
  health: 'healthy' | 'low' | 'blocked' | 'disconnected';
  score: number;
  health_reasons: string[];
}

export class LatencySelector {
  private readonly root: string;
  private settings: GatewaySettings;
  private policy: RoutePolicy;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private healthFailures = 0;
  private recoveryFailures = 0;
  private nextRecoveryAt = 0;
  private pendingSwitch: Record<string, unknown> | null = null;
  private rejectedCandidates: Record<string, number> = {};
  private rejectedEntries: Record<string, number> = {};
  private lastHealth: Record<string, unknown> = {};
  private manualAttempted: string | null = null;
  private lastFullScanAt = 0;
  private lastHealthCheckAt = 0;

  constructor(root: string, settings: GatewaySettings) {
    this.root = root;
    this.settings = settings;
    this.policy = policyFromSettings(settings);
    this.loadHealthState();
  }

  private getController(): ControllerClient | null {
    const secret = readTextSafe(path.join(this.root, 'state', 'controller-secret.txt'), '').trim();
    if (!secret) return null;
    return new ControllerClient(this.settings.ControllerPort, secret);
  }

  private async applySelectorGroup(
    ctrl: ControllerClient,
    groupTag: string,
    tag: string,
  ): Promise<boolean> {
    try {
      if (!(await ctrl.setSelector(groupTag, tag))) return false;
      return await ctrl.setSelector('sakura', groupTag);
    } catch {
      return false;
    }
  }

  private loadHealthState(): void {
    const saved = readJsonSafe<Record<string, unknown> | null>(
      path.join(this.root, 'state', 'sakura-health.json'),
      null,
    );
    if (!saved) return;
    this.healthFailures = Math.max(0, Math.trunc(Number(saved.consecutive_below_threshold ?? 0)));
    this.recoveryFailures = Math.max(0, Math.trunc(Number(saved.recovery_failures ?? 0)));
    this.nextRecoveryAt = Math.max(0, Number(saved.next_recovery_at ?? 0));
    this.pendingSwitch =
      saved.pending_switch && typeof saved.pending_switch === 'object'
        ? (saved.pending_switch as Record<string, unknown>)
        : null;
    const nowSec = Date.now() / 1000;
    const rejLimit = nowSec + Math.max(1, Number(this.settings.SakuraRejectionSeconds ?? 300));
    const rej = saved.rejected_candidates as Record<string, unknown> | undefined;
    if (rej && typeof rej === 'object') {
      for (const [tag, until] of Object.entries(rej)) {
        if (typeof until === 'number' && until > nowSec) {
          this.rejectedCandidates[tag] = Math.min(until, rejLimit);
        }
      }
    }
    if (saved.last_health && typeof saved.last_health === 'object') {
      this.lastHealth = saved.last_health as Record<string, unknown>;
    }
  }

  private saveHealthState(extra: Record<string, unknown> = {}): void {
    const nowSec = Date.now() / 1000;
    for (const [tag, until] of Object.entries(this.rejectedCandidates)) {
      if (until <= nowSec) delete this.rejectedCandidates[tag];
    }
    writeJsonAtomic(path.join(this.root, 'state', 'sakura-health.json'), {
      updated_at: formatLocalIsoTimestamp(),
      consecutive_below_threshold: this.healthFailures,
      recovery_failures: this.recoveryFailures,
      next_recovery_at: this.nextRecoveryAt,
      pending_switch: this.pendingSwitch,
      rejected_candidates: this.rejectedCandidates,
      last_health: this.lastHealth,
      ...extra,
    });
  }

  private readOutbounds(): OutboundsPayload | null {
    return readJsonSafe<OutboundsPayload | null>(path.join(this.root, 'state', 'sakura-outbounds.json'), null);
  }

  private findMember(data: OutboundsPayload, tag: string): CandidateMember | null {
    for (const [region, info] of Object.entries(data.region_groups || {})) {
      if (info.nodes.includes(tag)) {
        return { tag, name: data.names?.[tag] || tag, region, group: info.group };
      }
    }
    const runtime = loadRuntimeOutbounds(this.root);
    const runtimeNode = runtime?.nodes.find((node) => node.tag === tag);
    if (runtime && runtimeNode) {
      return {
        tag,
        name: runtime.names[tag] || tag,
        region: runtime.region,
        group: runtime.group,
      };
    }
    return null;
  }

  private async currentActiveMember(data: OutboundsPayload): Promise<CandidateMember | null> {
    const ctrl = this.getController();
    if (!ctrl) return null;
    try {
      const top = await ctrl.getProxy('sakura', 2000);
      let tag = top?.now || '';
      for (let depth = 0; depth < 3 && tag; depth += 1) {
        const member = this.findMember(data, tag);
        if (member) return member;
        const group = await ctrl.getProxy(tag, 2000);
        const next = group?.now || '';
        if (!next || next === tag) break;
        tag = next;
      }
    } catch {
      // Ignore
    }
    return null;
  }

  async applyManualSelection(): Promise<boolean> {
    const sel = loadSelectionState(this.root, this.settings);
    if (sel.mode !== 'manual' || !sel.node) return false;
    const data = this.readOutbounds();
    const ctrl = this.getController();
    if (!data || !ctrl) return false;
    const member = this.findMember(data, sel.node);
    if (!member) {
      writeJsonAtomic(path.join(this.root, 'state', 'sakura-selection.json'), {
        ok: false,
        selection_mode: 'manual',
        auto_scope: sel.scope,
        regions: this.settings.SakuraSelectionRegions,
        region: null,
        group: null,
        tag: sel.node,
        active_tag: null,
        name: null,
        manual: true,
        applied: false,
        error: '未找到节点',
        tested_at: formatLocalIsoTimestamp(),
      });
      return false;
    }
    let ok1 = false;
    let ok2 = false;
    let error = '';
    try {
      ok1 = await ctrl.setSelector(member.group, member.tag);
      if (!ok1) {
        error = `设置节点组 ${member.group} 失败`;
      } else {
        ok2 = await ctrl.setSelector('sakura', member.group);
        if (!ok2) error = '设置 sakura 选择器失败';
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const applied = ok1 && ok2;
    if (applied) {
      this.manualAttempted = sel.node;
      this.lastHealthCheckAt = 0;
      this.pendingSwitch = null;
      this.healthFailures = 0;
      this.recoveryFailures = 0;
    }
    writeJsonAtomic(path.join(this.root, 'state', 'sakura-selection.json'), {
      ok: applied,
      selection_mode: 'manual',
      auto_scope: sel.scope,
      regions: this.settings.SakuraSelectionRegions,
      region: member.region,
      group: member.group,
      tag: member.tag,
      active_tag: member.tag,
      name: member.name,
      manual: true,
      applied,
      ...(applied ? {} : { error }),
      tested_at: formatLocalIsoTimestamp(),
    });
    return applied;
  }

  private async measureCandidateQuality(proxyPort: number, timeoutMs: number): Promise<{
    ok: boolean;
    complete: boolean;
    effectiveKbps: number;
    bodyKbps: number;
    firstByteMs: number;
    chatgptOk: boolean;
    chatgptStatus: number;
    chatgptMs: number;
    googleOk: boolean;
    googleStatus: number;
    googleMs: number;
  }> {
    const dl = await httpsViaLocalConnectProxy({
      proxyPort,
      host: HEALTH_CHECK_DOWNLOAD_DOMAIN,
      urlPath: `/__down?bytes=${HEALTH_BYTES}&health=${Date.now()}`,
      expectedMinBytes: HEALTH_BYTES,
      timeoutMs,
    });
    if (!dl.ok) {
      return {
        ok: false,
        complete: false,
        effectiveKbps: 0,
        bodyKbps: 0,
        firstByteMs: dl.firstByteMs,
        chatgptOk: false,
        chatgptStatus: 0,
        chatgptMs: 0,
        googleOk: false,
        googleStatus: 0,
        googleMs: 0,
      };
    }

    const [cgpt, goog] = await Promise.all([
      httpsViaLocalConnectProxy({
        proxyPort,
        host: 'chatgpt.com',
        urlPath: '/robots.txt',
        timeoutMs: Math.min(timeoutMs, 10_000),
      }),
      httpsViaLocalConnectProxy({
        proxyPort,
        host: 'daily-cloudcode-pa.googleapis.com',
        urlPath: '/v1internal:loadCodeAssist',
        method: 'POST',
        body: '{}',
        timeoutMs: Math.min(timeoutMs, 10_000),
      }),
    ]);

    const chatgptOk = cgpt.statusCode === 200;
    const googleOk = GOOGLE_OK_STATUSES.has(goog.statusCode);

    return {
      ok: dl.ok && chatgptOk,
      complete: dl.ok,
      effectiveKbps: dl.effectiveKbps,
      bodyKbps: dl.bodyKbps,
      firstByteMs: dl.firstByteMs,
      chatgptOk,
      chatgptStatus: cgpt.statusCode,
      chatgptMs: cgpt.totalMs,
      googleOk,
      googleStatus: goog.statusCode,
      googleMs: goog.totalMs,
    };
  }

  private async probeControllerDelay(ctrl: ControllerClient, tag: string, timeoutMs: number): Promise<number | null> {
    const nowSec = Date.now() / 1000;
    const proxy = await ctrl.getProxy(tag, 2500);
    const entries =
      proxy && Array.isArray(proxy.all) && proxy.all.length > 0
        ? [proxy.now, ...proxy.all].filter((x): x is string => Boolean(x))
        : [tag];
    const uniqueEntries = Array.from(new Set(entries)).filter(
      (e) => (this.rejectedEntries[e] ?? 0) <= nowSec,
    );

    for (const entry of uniqueEntries) {
      const delays = await Promise.all(
        PROBE_URLS.map((u) => ctrl.probeDelay(entry, u, timeoutMs)),
      );
      const valid = delays
        .filter((d) => d.status === 'ok' && d.delayMs !== null && d.delayMs > 0)
        .map((d) => d.delayMs!);
      if (valid.length > 0) {
        return Math.min(...valid);
      }
      this.rejectedEntries[entry] = nowSec + ENTRY_REJECTION_SECONDS;
    }
    return null;
  }

  async selectOnce(options: { candidates?: CandidateMember[]; apply?: boolean } = {}): Promise<EvaluatedCandidate | null> {
    this.settings = loadSettings(this.root, false);
    this.policy = policyFromSettings(this.settings);
    const apply = options.apply ?? true;

    const sel = loadSelectionState(this.root, this.settings);
    if (sel.mode === 'manual') {
      await this.applyManualSelection();
      return null;
    }

    const data = this.readOutbounds();
    const ctrl = this.getController();
    if (!data || !ctrl) return null;

    // Only advance the scan schedule once the controller is actually reachable;
    // otherwise keep retrying on the next tick while the core is starting up.
    let controllerReady = false;
    try {
      controllerReady = (await ctrl.getConfigs(1500)) !== null;
    } catch {
      controllerReady = false;
    }
    if (!controllerReady) return null;

    // Mark the scan attempt before probing so a failed scan (e.g. under relay
    // congestion) still advances the schedule instead of retrying every 30s.
    this.lastFullScanAt = Date.now();

    const current = await this.currentActiveMember(data);
    const nowSec = Date.now() / 1000;
    const rejSeconds = Math.max(1, Number(this.settings.SakuraRejectionSeconds ?? 300));

    let poolMembers: CandidateMember[];
    if (options.candidates) {
      poolMembers = options.candidates;
    } else {
      const poolRegions =
        sel.scope === 'all'
          ? Object.keys(data.region_groups || {})
          : (this.settings.SakuraSelectionRegions || []).filter((r) => Boolean(data.region_groups?.[r]));
      poolMembers = [];
      for (const region of poolRegions) {
        const grp = data.region_groups[region];
        if (!grp) continue;
        for (const tag of grp.nodes) {
          const name = data.names?.[tag] || tag;
          if (name.includes('倍消耗')) continue;
          if (tag !== current?.tag && (this.rejectedCandidates[tag] ?? 0) > nowSec) continue;
          poolMembers.push({ tag, name, region, group: grp.group });
        }
      }
      if (current && !poolMembers.some((m) => m.tag === current.tag)) {
        poolMembers.unshift(current);
      }
    }

    if (poolMembers.length === 0) return null;

    const probeTimeoutMs = Math.max(1000, Number(this.settings.SakuraProbeTimeoutSeconds ?? 12) * 1000);
    const delayResults: Array<{ member: CandidateMember; delay: number }> = [];

    let idx = 0;
    // Chained serial dialing through one domestic relay saturates quickly;
    // keep probe concurrency lower to avoid self-induced timeouts.
    const probeConcurrency = this.settings.SakuraViaDomestic ? 4 : 9;
    const workers = Array.from({ length: Math.min(probeConcurrency, poolMembers.length) }, async () => {
      while (idx < poolMembers.length) {
        const m = poolMembers[idx];
        idx += 1;
        const d = await this.probeControllerDelay(ctrl, m.tag, probeTimeoutMs);
        if (d !== null) {
          delayResults.push({ member: m, delay: d });
        } else if (m.tag !== current?.tag) {
          this.rejectedCandidates[m.tag] = Date.now() / 1000 + rejSeconds;
        }
      }
    });
    await Promise.all(workers);

    if (delayResults.length === 0) {
      this.saveHealthState();
      return null;
    }

    delayResults.sort((a, b) => a.delay - b.delay || a.member.tag.localeCompare(b.member.tag));
    const limit = Math.max(1, Math.trunc(Number(this.settings.SakuraCandidateProbeLimit ?? 20)));
    const configuredTags = getConfiguredOutboundTags(this.root);
    const shortlisted = delayResults
      .filter((x) => configuredTags.size === 0 || configuredTags.has(x.member.tag))
      .slice(0, limit);
    if (
      current &&
      (configuredTags.size === 0 || configuredTags.has(current.tag)) &&
      !shortlisted.some((x) => x.member.tag === current.tag)
    ) {
      const currDelay = delayResults.find((x) => x.member.tag === current.tag)?.delay ?? 999;
      shortlisted.push({ member: current, delay: currDelay });
    }
    // Always evaluate the active node first so a scan budget exhaustion cannot
    // make the baseline look missing and trigger an unnecessary switch.
    if (current) {
      const currentShortIdx = shortlisted.findIndex((x) => x.member.tag === current.tag);
      if (currentShortIdx > 0) {
        const [currentItem] = shortlisted.splice(currentShortIdx, 1);
        shortlisted.unshift(currentItem);
      }
    }

    const budgetDeadline = Date.now() + Math.max(10, Number(this.settings.SakuraScanBudgetSeconds ?? 180)) * 1000;
    const evaluated: EvaluatedCandidate[] = [];

    const pool = await openIsolatedProbePool(
      this.root,
      shortlisted.map((x) => x.member.tag),
    );
    try {
      for (const item of shortlisted) {
        if (Date.now() >= budgetDeadline) break;
        const pPort = pool.ports[item.member.tag];
        if (!pPort) continue;
        const q = await this.measureCandidateQuality(pPort, probeTimeoutMs);
        const assessed = assessRoute(
          {
            ok: q.ok,
            complete: q.complete,
            chatgpt_ok: q.chatgptOk,
            effective_throughput_kbps: q.effectiveKbps,
            throughput_kbps: q.bodyKbps,
            first_byte_ms: q.firstByteMs,
            stability: 1,
          },
          this.policy,
        );
        evaluated.push({
          ...item.member,
          delay: item.delay,
          ok: q.ok,
          complete: q.complete,
          stability: 1,
          throughput_kbps: q.bodyKbps,
          effective_throughput_kbps: q.effectiveKbps,
          first_byte_ms: q.firstByteMs,
          chatgpt_ok: q.chatgptOk,
          chatgpt_status: q.chatgptStatus,
          chatgpt_ms: q.chatgptMs,
          google_ok: q.googleOk,
          google_status: q.googleStatus,
          google_ms: q.googleMs,
          health: assessed.health,
          score: assessed.score,
          health_reasons: assessed.reasons,
        });
      }

      // 3-sample median refinement for top 3 working candidates
      const topThree = [...evaluated]
        .filter((e) => e.ok && e.chatgpt_ok)
        .sort(
          (a, b) =>
            b.effective_throughput_kbps - a.effective_throughput_kbps ||
            b.throughput_kbps - a.throughput_kbps,
        )
        .slice(0, 3);

      for (const cand of topThree) {
        if (Date.now() >= budgetDeadline) break;
        const pPort = pool.ports[cand.tag];
        if (!pPort) continue;
        const s2 = await this.measureCandidateQuality(pPort, probeTimeoutMs);
        const s3 = await this.measureCandidateQuality(pPort, probeTimeoutMs);
        const samples = [
          {
            ok: cand.ok,
            eff: cand.effective_throughput_kbps,
            body: cand.throughput_kbps,
            fb: cand.first_byte_ms,
            google: cand.google_ok,
          },
          { ok: s2.ok, eff: s2.effectiveKbps, body: s2.bodyKbps, fb: s2.firstByteMs, google: s2.googleOk },
          { ok: s3.ok, eff: s3.effectiveKbps, body: s3.bodyKbps, fb: s3.firstByteMs, google: s3.googleOk },
        ];
        const okCount = samples.filter((s) => s.ok).length;
        cand.ok = okCount >= 2;
        cand.chatgpt_ok = cand.ok;
        cand.stability = Math.round((okCount / 3) * 100) / 100;
        cand.effective_throughput_kbps = medianNum(samples.map((s) => (s.ok ? s.eff : 0)));
        cand.throughput_kbps = medianNum(samples.map((s) => (s.ok ? s.body : 0)));
        cand.first_byte_ms = medianNum(samples.filter((s) => s.ok).map((s) => s.fb));
        cand.google_ok = samples.some((s) => s.google);
        const reassessed = assessRoute(cand, this.policy);
        cand.health = reassessed.health;
        cand.score = reassessed.score;
        cand.health_reasons = reassessed.reasons;
      }
    } finally {
      pool.close();
    }

    const ranked = evaluated
      .filter((e) => e.ok && e.chatgpt_ok)
      .sort((a, b) => {
        if (a.google_ok !== b.google_ok) return a.google_ok ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        if (b.effective_throughput_kbps !== a.effective_throughput_kbps) {
          return b.effective_throughput_kbps - a.effective_throughput_kbps;
        }
        if (b.throughput_kbps !== a.throughput_kbps) return b.throughput_kbps - a.throughput_kbps;
        return a.delay - b.delay;
      });

    if (ranked.length === 0) {
      this.saveHealthState();
      return null;
    }

    let chosen = ranked[0];
    if (!apply) {
      return chosen;
    }

    const currentEval = current ? evaluated.find((e) => e.tag === current.tag) : undefined;
    const currentExpected = Boolean(
      current && shortlisted.some((x) => x.member.tag === current.tag),
    );
    if (currentExpected && !currentEval) {
      // The active node could not be evaluated (e.g. budget exhausted); do not
      // switch away from an unmeasured baseline.
      this.saveHealthState();
      return null;
    }
    if (currentEval && chosen.tag !== currentEval.tag) {
      const googleUpgrade = chosen.google_ok && !currentEval.google_ok;
      if (!googleUpgrade && !isMeaningfullyBetter(chosen, currentEval, this.policy)) {
        chosen = currentEval;
      }
    }

    let tunVerified = false;
    let tunStats: Partial<HttpsViaProxyResult> = {};

    // Direct host-stack TUN validation only makes sense when Kiri TUN actually
    // owns system routing. In pure System Proxy mode (TunEnabled === false),
    // directHttpsCheck bypasses the local proxy and would fail on foreign
    // targets like chatgpt.com, falsely rolling back every auto-select run.
    if (this.settings.SakuraTunValidation && this.settings.TunEnabled !== false) {
      const finalists = Array.from(new Set([chosen, ...ranked.slice(0, 3), ...(currentEval ? [currentEval] : [])]));
      let winner: EvaluatedCandidate | null = null;
      for (const fin of finalists) {
        if (!(await this.applySelectorGroup(ctrl, fin.group, fin.tag))) continue;
        await flushSystemDnsCacheAsync();
        const dlTun = await directHttpsCheck(HEALTH_CHECK_DOWNLOAD_DOMAIN, `/__down?bytes=131072&t=${Date.now()}`, 131072, 12_000);
        if (!dlTun.ok) continue;
        const c1 = await directHttpsCheck('chatgpt.com', '/robots.txt', 0, 10_000);
        const c2 = c1.ok ? await directHttpsCheck('chatgpt.com', '/robots.txt', 0, 10_000) : c1;
        if (c1.ok && c2.ok) {
          winner = fin;
          tunVerified = true;
          tunStats = dlTun;
          break;
        }
      }
      if (!winner) {
        if (current) {
          await this.applySelectorGroup(ctrl, current.group, current.tag);
        }
        return null;
      }
      chosen = winner;
    } else if (!(await this.applySelectorGroup(ctrl, chosen.group, chosen.tag))) {
      if (current) {
        await this.applySelectorGroup(ctrl, current.group, current.tag);
      }
      this.saveHealthState();
      return null;
    }

    this.healthFailures = 0;
    this.recoveryFailures = 0;
    this.nextRecoveryAt = 0;
    this.pendingSwitch = null;
    this.saveHealthState();

    writeJsonAtomic(path.join(this.root, 'state', 'sakura-selection.json'), {
      ok: true,
      selection_mode: 'auto',
      auto_scope: sel.scope,
      regions: this.settings.SakuraSelectionRegions,
      region: chosen.region,
      group: chosen.group,
      tag: chosen.tag,
      active_tag: chosen.tag,
      name: chosen.name,
      delay: chosen.delay,
      throughput_kbps: chosen.throughput_kbps,
      effective_throughput_kbps: chosen.effective_throughput_kbps,
      first_byte_ms: chosen.first_byte_ms,
      chatgpt_ok: chosen.chatgpt_ok,
      chatgpt_status: chosen.chatgpt_status,
      chatgpt_ms: chosen.chatgpt_ms,
      google_ok: chosen.google_ok,
      google_status: chosen.google_status,
      google_ms: chosen.google_ms,
      tun_verified: tunVerified,
      tun_throughput_kbps: tunStats.bodyKbps ?? 0,
      tun_effective_throughput_kbps: tunStats.effectiveKbps ?? 0,
      tun_first_byte_ms: tunStats.firstByteMs ?? 0,
      quality_verified: true,
      minimum_throughput_kbps: this.settings.SakuraMinimumThroughputKBps,
      minimum_effective_kbps: this.policy.minimumEffectiveKbps,
      score: chosen.score,
      health: chosen.health,
      health_reasons: chosen.health_reasons,
      applied: true,
      candidate: chosen,
      candidates: ranked.slice(0, 5),
      reachable: delayResults.length,
      total: poolMembers.length,
      verified: true,
      probe_isolated: true,
      tested_at: formatLocalIsoTimestamp(),
    });

    this.lastFullScanAt = Date.now();
    return chosen;
  }

  async healthCheckOnce(): Promise<Record<string, unknown> | null> {
    this.settings = loadSettings(this.root, false);
    this.policy = policyFromSettings(this.settings);
    const allowSwitch = loadSelectionState(this.root, this.settings).mode !== 'manual';

    const data = this.readOutbounds();
    const ctrl = this.getController();
    if (!data || !ctrl) return null;

    const current = await this.currentActiveMember(data);
    if (!current) return null;

    const timeoutMs = Math.max(3000, Number(this.settings.SakuraProbeTimeoutSeconds ?? 12) * 1000);
    // The download probe host is pinned to the `sakura` selector by a built-in
    // route rule in config-generator, so this measures the current node instead
    // of the Rule-mode domestic fallback.
    const dl = await httpsViaLocalConnectProxy({
      proxyPort: this.settings.MixedPort,
      host: HEALTH_CHECK_DOWNLOAD_DOMAIN,
      urlPath: `/__down?bytes=${HEALTH_BYTES}&hc=${Date.now()}`,
      expectedMinBytes: HEALTH_BYTES,
      timeoutMs,
    });

    // Measure latency with the same warm-connection semantics as the node page
    // (and SakuraCat unified-delay). Run it after the download probe so it does
    // not add contention to the throughput measurement.
    let latencyMs: number | null = null;
    if (dl.ok) {
      let warmAvailable = false;
      try {
        const warm = await probeWarmNodeDelays(this.root, [current.tag], { timeoutMs, concurrency: 1 });
        warmAvailable = true;
        const measured = warm[current.tag];
        if (
          measured?.status === 'ok' &&
          typeof measured.delayMs === 'number' &&
          Number.isFinite(measured.delayMs) &&
          measured.delayMs > 0
        ) {
          latencyMs = Math.round(measured.delayMs);
        }
      } catch {
        warmAvailable = false;
      }
      if (!warmAvailable) {
        const fallback = await ctrl.probeDelay(current.tag, NODE_DELAY_PROBE_URL, timeoutMs);
        if (
          fallback.status === 'ok' &&
          typeof fallback.delayMs === 'number' &&
          Number.isFinite(fallback.delayMs) &&
          fallback.delayMs > 0
        ) {
          latencyMs = Math.round(fallback.delayMs);
        }
      }
      if (latencyMs !== null) {
        recordNodeDelayResult(this.root, {
          tag: current.tag,
          status: 'ok',
          delayMs: latencyMs,
          hint: `${latencyMs} ms`,
        });
      }
    }

    let chatgptOk = false;
    let chatgptStatus = 0;
    let chatgptMs = 0;
    if (dl.ok) {
      const cgpt = await httpsViaLocalConnectProxy({
        proxyPort: this.settings.MixedPort,
        host: 'chatgpt.com',
        urlPath: '/robots.txt',
        timeoutMs: Math.min(timeoutMs, 10_000),
      });
      chatgptOk = cgpt.statusCode === 200;
      chatgptStatus = cgpt.statusCode;
      chatgptMs = cgpt.totalMs;
    }

    const assessed = assessRoute(
      {
        ok: dl.ok,
        complete: dl.ok,
        chatgpt_ok: dl.ok ? chatgptOk : undefined,
        effective_throughput_kbps: dl.effectiveKbps,
        throughput_kbps: dl.bodyKbps,
        first_byte_ms: dl.firstByteMs,
      },
      this.policy,
    );

    const record = {
      checked_at: formatLocalIsoTimestamp(),
      region: current.region,
      group: current.group,
      tag: current.tag,
      ok: dl.ok,
      complete: dl.ok,
      status: dl.statusCode,
      bytes: dl.bytes,
      connect_ms: dl.connectMs,
      first_byte_ms: dl.firstByteMs,
      latency_ms: latencyMs,
      total_ms: dl.totalMs,
      effective_throughput_kbps: dl.effectiveKbps,
      throughput_kbps: dl.bodyKbps,
      health: assessed.health,
      score: assessed.score,
      health_reasons: assessed.reasons,
      chatgpt_ok: chatgptOk,
      chatgpt_status: chatgptStatus,
      chatgpt_ms: chatgptMs,
    };
    this.lastHealth = record;
    this.lastHealthCheckAt = Date.now();

    if (!allowSwitch) {
      this.pendingSwitch = null;
      this.saveHealthState();
      return record;
    }

    // Handle active 2-round pending switch observation
    if (this.pendingSwitch) {
      const swTag = String(this.pendingSwitch.switched_tag || '');
      if (swTag !== current.tag) {
        this.pendingSwitch = null;
      } else {
        const samples = Array.isArray(this.pendingSwitch.samples)
          ? [...(this.pendingSwitch.samples as Array<Record<string, unknown>>), record]
          : [record];
        this.pendingSwitch.samples = samples;

        if (assessed.health === 'disconnected' || samples.length >= 2) {
          const decision =
            assessed.health === 'disconnected'
              ? { keep: false, reason: 'switched node disconnected' }
              : pendingDecision(
                  (this.pendingSwitch.baseline as Record<string, unknown>) || {},
                  samples,
                  record,
                  this.policy,
                );

          if (decision.keep) {
            this.pendingSwitch = null;
            this.saveHealthState({ last_outcome: { action: 'accept', reason: decision.reason } });
            return record;
          }

          const prevTag = String(this.pendingSwitch.previous_tag || '');
          const prevGroup = String(this.pendingSwitch.previous_group || '');
          const prevOk = prevTag ? (await this.probeControllerDelay(ctrl, prevTag, 5000)) !== null : false;
          if (prevOk && prevGroup && prevTag) {
            const restored = await this.applySelectorGroup(ctrl, prevGroup, prevTag);
            if (restored) {
              const prevMember = this.findMember(data, prevTag);
              const selectionPath = path.join(this.root, 'state', 'sakura-selection.json');
              const existingSelection = readJsonSafe<Record<string, unknown>>(selectionPath, {});
              writeJsonAtomic(selectionPath, {
                ...existingSelection,
                ok: true,
                applied: true,
                selection_mode: 'auto',
                auto_scope: loadSelectionState(this.root, this.settings).scope,
                region: prevMember?.region ?? existingSelection.region ?? null,
                group: prevGroup,
                tag: prevTag,
                active_tag: prevTag,
                name: prevMember?.name ?? existingSelection.name ?? null,
                tested_at: formatLocalIsoTimestamp(),
              });
              if (assessed.health === 'disconnected' || assessed.health === 'blocked') {
                this.rejectedCandidates[swTag] =
                  Date.now() / 1000 + Math.max(1, Number(this.settings.SakuraRejectionSeconds ?? 300));
              }
            }
          }
          this.pendingSwitch = null;
        }
        this.saveHealthState();
        return record;
      }
    }

    if (assessed.health === 'healthy') {
      this.healthFailures = 0;
      this.recoveryFailures = 0;
      this.saveHealthState();
      return record;
    }

    this.healthFailures += 1;
    if (assessed.health !== 'disconnected' && this.healthFailures < 2) {
      this.saveHealthState();
      return record;
    }

    const nowSec = Date.now() / 1000;
    if (nowSec < this.nextRecoveryAt) {
      this.saveHealthState({ last_outcome: { action: 'backoff' } });
      return record;
    }

    // Targeted recovery shortlist
    const prevSelection = readJsonSafe<{ candidates?: Array<{ tag?: string }> }>(
      path.join(this.root, 'state', 'sakura-selection.json'),
      {},
    );
    const recoveryMembers: CandidateMember[] = [current];
    for (const c of prevSelection.candidates || []) {
      if (c?.tag && !recoveryMembers.some((m) => m.tag === c.tag)) {
        const found = this.findMember(data, c.tag);
        if (found) recoveryMembers.push(found);
      }
      if (recoveryMembers.length >= 6) break;
    }

    const candidate = await this.selectOnce({
      candidates: recoveryMembers.length > 1 ? recoveryMembers : undefined,
      apply: false,
    });

    if (
      candidate &&
      candidate.tag !== current.tag &&
      ((assessed.health === 'disconnected' || assessed.health === 'blocked') ||
        isMeaningfullyBetter(candidate, record, this.policy))
    ) {
      const switched = await this.applySelectorGroup(ctrl, candidate.group, candidate.tag);
      if (switched) {
        this.pendingSwitch = {
          previous_region: current.region,
          previous_group: current.group,
          previous_tag: current.tag,
          switched_region: candidate.region,
          switched_group: candidate.group,
          switched_tag: candidate.tag,
          cross_region: current.region !== candidate.region,
          baseline_kbps: record.effective_throughput_kbps,
          baseline_health: record.health,
          baseline: record,
          samples: [],
          started_at: formatLocalIsoTimestamp(),
        };
        this.healthFailures = 0;
        this.recoveryFailures = 0;
        this.saveHealthState({ last_outcome: { action: 'switch', to: candidate.tag } });
        return record;
      }
    }

    this.recoveryFailures += 1;
    this.nextRecoveryAt = nowSec + backoffSeconds(this.recoveryFailures, this.policy);
    this.saveHealthState({ last_outcome: { action: 'backoff' } });
    return record;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    const tick = async () => {
      if (!this.running) return;
      try {
        this.settings = loadSettings(this.root, false);
        const sel = loadSelectionState(this.root, this.settings);
        const healthIntervalMs = Math.max(60_000, Number(this.settings.SakuraHealthCheckMinutes ?? 5) * 60_000);
        if (sel.mode === 'manual') {
          let manualReady = true;
          if (this.manualAttempted !== sel.node) {
            manualReady = await this.applyManualSelection();
          } else {
            // A core reload resets sing-box selectors while this worker stays
            // alive; verify the active selector still points at the manual node.
            const data = this.readOutbounds();
            const active = data ? await this.currentActiveMember(data) : null;
            if (active && active.tag !== sel.node) {
              this.manualAttempted = null;
              manualReady = await this.applyManualSelection();
            }
          }
          if (
            manualReady &&
            (Date.now() - this.lastHealthCheckAt >= healthIntervalMs || this.lastHealthCheckAt === 0)
          ) {
            await this.healthCheckOnce();
          }
        } else {
          const scanIntervalMs = Math.max(60_000, Number(this.settings.SakuraLatencyIntervalMinutes ?? 60) * 60_000);

          if (!this.pendingSwitch && Date.now() - this.lastFullScanAt >= scanIntervalMs) {
            await this.selectOnce({ apply: true });
          } else if (Date.now() - this.lastHealthCheckAt >= healthIntervalMs || this.lastHealthCheckAt === 0) {
            await this.healthCheckOnce();
          }
        }
      } catch {
        // Keep selector loop alive
      }
      if (this.running) {
        this.timer = setTimeout(tick, 30_000);
      }
    };

    this.timer = setTimeout(tick, 3_000);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
