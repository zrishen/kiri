import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  appendRotatingLog,
  readJsonSafe,
  readTextSafe,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-fs';
import { normalizeDefaultRoute } from './config-generator';
import { ControllerClient } from './controller-client';
import {
  normalizeVirtualLanSettings,
  queryEasyTierPeers,
  resolveEasyTierCoreBinary,
  validateVirtualLanSettings,
  virtualLanNeedsDomestic,
  virtualLanUsesP2p,
} from './easytier';
import { LatencySelector, loadSelectionState, saveSelectionState } from './latency-selector';
import { recordNodeDelayResult, recordNodeDelayResultsBatch } from './node-delays';
import { probeWarmNodeDelays } from './node-latency-probe';
import {
  detectConflictingTunsAsync,
  detectConflictingTunsFast,
  isOwnTunUp,
  isProcessElevated,
  probeTcpPort,
} from './network';
import {
  callHelperAction,
  ensureHelperSecret,
  getHelperSecretPath,
  getHelperStatePath,
  HELPER_TASK_NAME,
  HelperServerHandle,
  pingHelper,
  startHelperServer,
} from './service-helper';
import { loadSettings, resolveSingBoxBinary, updateLocalSettings } from './settings';
import { importSubscriptionUrl, OutboundsPayload, updateSubscription } from './subscription';
import { loadRuntimeOutbounds } from './runtime-outbounds';
import { isPidAlive } from './process-identity';
import { isTimestampBeforeBoot } from './supervisor-lock';
import {
  disableWindowsSystemProxy,
  enableWindowsSystemProxy,
  getWindowsSystemProxyAsync,
  SystemProxyStatus,
} from './system-proxy';
import { validateDomainList } from '../shared/domains';
import { NODE_DELAY_PROBE_TIMEOUT_MS, NODE_DELAY_PROBE_URL } from '../shared/probes';
import {
  ActionResponse,
  DashboardSnapshot,
  DefaultRoute,
  NodeCatalogEntry,
  NodeDelayResult,
  ProxyMode,
  VirtualLanSettings,
} from '../shared/types';

export const AUTOSTART_TASK_NAME = 'KiriService';
export const BACKGROUND_TASK_NAME = 'KiriBackground';

export { isPidAlive } from './process-identity';

function queryScheduledTask(taskName: string): { exists: boolean; enabled: boolean; state: string | null } {
  if (process.platform !== 'win32') {
    return { exists: false, enabled: false, state: null };
  }
  try {
    const script = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $t = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue; if ($t) { @{ Exists=$true; Enabled=($t.Settings.Enabled -and $t.State -ne 'Disabled'); State=[string]$t.State } | ConvertTo-Json -Compress } else { @{ Exists=$false } | ConvertTo-Json -Compress }`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 6000 },
    ).trim();
    const parsed = JSON.parse(out) as { Exists?: boolean; Enabled?: boolean; State?: string };
    return {
      exists: Boolean(parsed.Exists),
      enabled: Boolean(parsed.Enabled),
      state: parsed.State ?? null,
    };
  } catch {
    return { exists: false, enabled: false, state: null };
  }
}

export function getAutostartInfo(): { installed: boolean; enabled: boolean; state: string | null; taskName: string } {
  const primary = queryScheduledTask(AUTOSTART_TASK_NAME);
  if (primary.exists) {
    return { installed: true, enabled: primary.enabled, state: primary.state, taskName: AUTOSTART_TASK_NAME };
  }
  return { installed: false, enabled: false, state: null, taskName: AUTOSTART_TASK_NAME };
}

function probeGatewayHttp(port: number, timeoutMs = 2000): Promise<{ reachable: boolean; mode: string | null }> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/__status', agent: false, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve({ reachable: false, mode: null });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { mode?: string };
            resolve({ reachable: true, mode: parsed.mode ?? null });
          } catch {
            resolve({ reachable: true, mode: null });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, mode: null });
    });
    req.on('error', () => resolve({ reachable: false, mode: null }));
  });
}

let cachedAutostart: { installed: boolean; enabled: boolean; state: string | null } = {
  installed: false,
  enabled: false,
  state: null,
};

let cachedHelperInstalled = false;

export function getHelperTaskInfo(): { installed: boolean; enabled: boolean; state: string | null } {
  const res = queryScheduledTask(HELPER_TASK_NAME);
  return { installed: res.exists, enabled: res.enabled, state: res.state };
}

function queryScheduledTaskAsync(
  taskName: string,
): Promise<{ exists: boolean; enabled: boolean; state: string | null }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ exists: false, enabled: false, state: null });
  }
  return new Promise((resolve) => {
    execFile(
      'schtasks.exe',
      ['/Query', '/TN', taskName, '/XML'],
      { encoding: 'utf-8', windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ exists: false, enabled: false, state: null });
          return;
        }
        const disabledMatch = /<Enabled>\s*false\s*<\/Enabled>/i.test(stdout);
        const enabled = !disabledMatch;
        resolve({
          exists: true,
          enabled,
          state: enabled ? 'Ready' : 'Disabled',
        });
      },
    );
  });
}

export async function getAutostartInfoAsync(): Promise<{
  installed: boolean;
  enabled: boolean;
  state: string | null;
  taskName: string;
}> {
  const primary = await queryScheduledTaskAsync(AUTOSTART_TASK_NAME);
  if (primary.exists) {
    return { installed: true, enabled: primary.enabled, state: primary.state, taskName: AUTOSTART_TASK_NAME };
  }
  return { installed: false, enabled: false, state: null, taskName: AUTOSTART_TASK_NAME };
}

export async function getHelperTaskInfoAsync(): Promise<{
  installed: boolean;
  enabled: boolean;
  state: string | null;
}> {
  const res = await queryScheduledTaskAsync(HELPER_TASK_NAME);
  return { installed: res.exists, enabled: res.enabled, state: res.state };
}

export interface TrayFastSnapshot {
  proxyMode: string;
  systemProxyOwnedByKiri: boolean;
  lanEnabled: boolean;
  lanRunning: boolean;
  domesticConfigured: boolean;
  foreignCount: number;
}

export async function collectTrayStateFast(root: string): Promise<TrayFastSnapshot> {
  const settings = loadSettings(root, false);
  const stateDir = path.join(root, 'state');
  const rawStatusJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'status.json'), {});
  const statusJson =
    typeof rawStatusJson.UpdatedAt === 'string' && isTimestampBeforeBoot(rawStatusJson.UpdatedAt)
      ? {}
      : rawStatusJson;
  const modeJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'mode.json'), {});
  const subJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'sakura-subscription.json'), {});
  const outboundsJson = readJsonSafe<OutboundsPayload | null>(path.join(stateDir, 'sakura-outbounds.json'), null);
  const lanCfg = normalizeVirtualLanSettings(settings.VirtualLan);
  const lanPid = typeof statusJson.LanPid === 'number' ? statusJson.LanPid : null;
  const lanRunning = Boolean(lanPid && isPidAlive(lanPid));
  const systemProxy = await getWindowsSystemProxyAsync(settings.PublicPort);
  const savedProxyMode = readTextSafe(path.join(stateDir, 'proxy-mode.txt'), '').trim();
  const modeFromJson = typeof modeJson.mode === 'string' ? modeJson.mode.trim() : '';
  const domesticConfigured = Boolean(
    settings.DomesticUpstream && String(settings.DomesticUpstream.type || '').trim(),
  );
  const foreignCount = typeof subJson.count === 'number' ? subJson.count : outboundsJson?.count ?? 0;

  return {
    proxyMode: savedProxyMode || modeFromJson || 'Rule',
    systemProxyOwnedByKiri: systemProxy.ownedByKiri,
    lanEnabled: lanCfg.enabled,
    lanRunning,
    domesticConfigured,
    foreignCount,
  };
}

export async function collectDashboardSnapshot(
  root: string,
  forceFull = true,
  options: { deepAdapterProbe?: boolean; launchStarting?: boolean; includeLanPeers?: boolean } = {},
): Promise<DashboardSnapshot> {
  const settings = loadSettings(root, false);
  const stateDir = path.join(root, 'state');

  const rawStatusJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'status.json'), {});
  const statusJson =
    typeof rawStatusJson.UpdatedAt === 'string' && isTimestampBeforeBoot(rawStatusJson.UpdatedAt)
      ? {}
      : rawStatusJson;
  const modeJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'mode.json'), {});
  const selectionJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'sakura-selection.json'), {});
  const healthJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'sakura-health.json'), {});
  const subJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'sakura-subscription.json'), {});
  const restartJson = readJsonSafe<Record<string, unknown>>(path.join(stateDir, 'service-restart.json'), {});
  const outboundsJson = readJsonSafe<OutboundsPayload | null>(path.join(stateDir, 'sakura-outbounds.json'), null);
  const nodeSel = loadSelectionState(root, settings);

  const lanCfg = normalizeVirtualLanSettings(settings.VirtualLan);
  const lanPid = typeof statusJson.LanPid === 'number' ? statusJson.LanPid : null;
  const lanRunning = Boolean(lanPid && isPidAlive(lanPid));
  const lanBinaryPresent = fs.existsSync(resolveEasyTierCoreBinary(root));

  const [publicOpen, mixedOpen, controllerOpen, httpProbe, helperPing, otherTuns, systemProxy, taskInfo, lanQuery] =
    await Promise.all([
      probeTcpPort('127.0.0.1', settings.PublicPort, 350),
      probeTcpPort('127.0.0.1', settings.MixedPort, 350),
      probeTcpPort('127.0.0.1', settings.ControllerPort, 350),
      probeGatewayHttp(settings.PublicPort, 500),
      pingHelper(root, 350),
      detectConflictingTunsAsync(settings.TunName, { waitForDeepProbe: options.deepAdapterProbe }),
      getWindowsSystemProxyAsync(settings.PublicPort),
      forceFull
        ? Promise.all([getAutostartInfoAsync(), getHelperTaskInfoAsync()])
        : Promise.resolve(null),
      lanRunning && options.includeLanPeers !== false
        ? queryEasyTierPeers(root, lanCfg.rpcPort, 1200)
        : Promise.resolve({ ok: false, ipv4: null, peers: [], error: null }),
    ]);

  if (taskInfo) {
    const [autoInfo, helperTask] = taskInfo;
    cachedAutostart = { installed: autoInfo.installed, enabled: autoInfo.enabled, state: autoInfo.state };
    cachedHelperInstalled = helperTask.installed;
  }

  const tunUp = isOwnTunUp(settings.TunName);

  const nodes: NodeCatalogEntry[] = [];
  const regions = [...(outboundsJson?.regions ?? [])];
  if (outboundsJson?.region_groups) {
    for (const [regionName, info] of Object.entries(outboundsJson.region_groups)) {
      for (const tag of info.nodes) {
        nodes.push({
          tag,
          name: outboundsJson.names?.[tag] || tag,
          region: regionName,
          group: info.group,
        });
      }
    }
  }
  // runtime-outbounds.json is an internal entry-override layer: config-generator
  // remaps subscription nodes onto these servers/ports. Do not expose the same
  // nodes a second time as a separate catalog group.
  const lastHealth = (healthJson.last_health as Record<string, unknown> | undefined) ?? {};
  const activeNodeTag =
    (typeof selectionJson.tag === 'string' ? selectionJson.tag : null) ??
    (typeof modeJson.node === 'string' ? modeJson.node : null);
  const lastHealthTag = typeof lastHealth.tag === 'string' ? lastHealth.tag : null;
  const healthMatchesNode = Boolean(activeNodeTag && lastHealthTag && lastHealthTag === activeNodeTag);
  const lastHealthLatencyMs =
    healthMatchesNode &&
    typeof lastHealth.latency_ms === 'number' &&
    Number.isFinite(lastHealth.latency_ms) &&
    lastHealth.latency_ms > 0
      ? Math.round(lastHealth.latency_ms)
      : null;
  const reasonsRaw = healthMatchesNode ? lastHealth.health_reasons : [];
  const reasons = Array.isArray(reasonsRaw) ? reasonsRaw.map(String).join('、') : '';

  const traffic = subJson.traffic as
    | { used?: number; upload?: number; download?: number; total?: number }
    | null
    | undefined;
  let usedBytes: number | null = null;
  let totalBytes: number | null = null;
  if (traffic && typeof traffic.total === 'number' && traffic.total > 0) {
    totalBytes = traffic.total;
    if (typeof traffic.used === 'number' && traffic.used >= 0) {
      usedBytes = traffic.used;
    } else if (typeof traffic.upload === 'number' || typeof traffic.download === 'number') {
      usedBytes = (traffic.upload ?? 0) + (traffic.download ?? 0);
    }
  }

  const subNameRaw = typeof subJson.name === 'string' ? subJson.name.trim() : '';
  const domesticConfigured = Boolean(
    settings.DomesticUpstream && String(settings.DomesticUpstream.type || '').trim(),
  );
  const domesticDomainsList = Array.isArray(settings.DomesticDomains) ? settings.DomesticDomains : [];
  const effectiveDefaultRoute = normalizeDefaultRoute(settings.DefaultRoute, domesticConfigured);

  const elevated = isProcessElevated();
  const helperRunning = helperPing.running;
  const tunEnabled = settings.TunEnabled !== false;

  const savedProxyMode = readTextSafe(path.join(stateDir, 'proxy-mode.txt'), '').trim();
  const modeFromJson = typeof modeJson.mode === 'string' ? modeJson.mode.trim() : '';
  const effectiveProxyMode =
    httpProbe.reachable && modeFromJson ? modeFromJson : savedProxyMode || modeFromJson || 'Rule';

  return {
    root,
    elevated,
    canControlService: true,
    helper: {
      installed: cachedHelperInstalled || helperRunning,
      running: helperRunning,
      pid: helperPing.pid,
    },
    collectedAt: new Date().toISOString(),
    service: {
      phase: typeof statusJson.Phase === 'string' ? statusJson.Phase : '',
      starting:
        options.launchStarting === true ||
        (typeof statusJson.Phase === 'string' && statusJson.Phase.toLowerCase() === 'starting'),
      supervisorPid: typeof statusJson.SupervisorPid === 'number' ? statusJson.SupervisorPid : null,
      corePid: typeof statusJson.CorePid === 'number' ? statusJson.CorePid : null,
      gatewayPid: typeof statusJson.GatewayPid === 'number' ? statusJson.GatewayPid : null,
      lanPid,
      updatedAt: typeof statusJson.UpdatedAt === 'string' ? statusJson.UpdatedAt : null,
    },
    ports: {
      publicPort: settings.PublicPort,
      mixedPort: settings.MixedPort,
      controllerPort: settings.ControllerPort,
      publicOpen,
      mixedOpen,
      controllerOpen,
    },
    network: {
      tunName: settings.TunName,
      tunEnabled,
      tunUp,
      otherTun: otherTuns.length > 0 ? otherTuns.join(', ') : null,
      physicalInterface: settings.PhysicalInterface || '',
    },
    systemProxy,
    http: httpProbe,
    autostart: cachedAutostart,
    mode: {
      proxy: effectiveProxyMode,
      foreign: typeof modeJson.foreign === 'string' ? modeJson.foreign : null,
      region: typeof modeJson.region === 'string' ? modeJson.region : null,
      nodeName: typeof modeJson.node_name === 'string' ? modeJson.node_name : null,
      nodeTag: typeof modeJson.node === 'string' ? modeJson.node : null,
      directDomains: settings.DirectDomains.length,
      domesticDomains: domesticDomainsList.length,
      foreignDomains: settings.ForeignDomains.length,
      defaultRoute: effectiveDefaultRoute,
      domesticConfigured,
    },
    node: {
      name:
        (typeof selectionJson.name === 'string' ? selectionJson.name : null) ??
        (typeof modeJson.node_name === 'string' ? modeJson.node_name : null),
      tag:
        (typeof selectionJson.tag === 'string' ? selectionJson.tag : null) ??
        (typeof modeJson.node === 'string' ? modeJson.node : null),
      region:
        (typeof selectionJson.region === 'string' ? selectionJson.region : null) ??
        (typeof modeJson.region === 'string' ? modeJson.region : null),
      health:
        healthMatchesNode && typeof lastHealth.health === 'string' ? lastHealth.health : null,
      delayMs: healthMatchesNode
        ? lastHealthLatencyMs
        : typeof selectionJson.delay === 'number'
          ? selectionJson.delay
          : typeof modeJson.delay === 'number'
            ? modeJson.delay
            : null,
      throughputKbps:
        healthMatchesNode && typeof lastHealth.effective_throughput_kbps === 'number'
          ? lastHealth.effective_throughput_kbps
          : null,
      reasons,
      selectionMode: nodeSel.mode,
      selectionScope: nodeSel.scope,
      selectionNode: nodeSel.node,
    },
    subscription: {
      name: subNameRaw || '主订阅',
      count: typeof subJson.count === 'number' ? subJson.count : outboundsJson?.count ?? 0,
      updatedAt: typeof subJson.updated_at === 'string' ? subJson.updated_at : null,
      ok: typeof subJson.ok === 'boolean' ? subJson.ok : null,
      error: typeof subJson.error === 'string' ? subJson.error : null,
      activeRegion: typeof subJson.active_region === 'string' ? subJson.active_region : null,
      usedBytes,
      totalBytes,
      urlConfigured: Boolean(String(settings.SubscriptionUrl || '').trim()),
    },
    catalog: {
      nodes,
      regions,
    },
    rules: {
      directDomains: settings.DirectDomains,
      domesticDomains: domesticDomainsList,
      foreignDomains: settings.ForeignDomains,
      defaultRoute: effectiveDefaultRoute,
      domesticUpstream: settings.DomesticUpstream,
      sakuraViaDomestic: Boolean(settings.SakuraViaDomestic),
    },
    virtualLan: {
      enabled: lanCfg.enabled,
      running: lanRunning,
      pid: lanRunning ? lanPid : null,
      binaryPresent: lanBinaryPresent,
      ipv4: lanQuery.ipv4 || (lanRunning && lanCfg.ipv4 ? lanCfg.ipv4.split('/')[0] : null),
      hostname: lanCfg.hostname,
      peers: lanQuery.peers,
      error:
        typeof statusJson.LanError === 'string' && statusJson.LanError.trim()
          ? statusJson.LanError.trim()
          : lanRunning && !lanQuery.ok
            ? lanQuery.error
            : null,
      config: lanCfg,
    },
    lastRestart: {
      ok: typeof restartJson.Ok === 'boolean' ? restartJson.Ok : null,
      phase: typeof restartJson.Phase === 'string' ? restartJson.Phase : null,
      error: typeof restartJson.Error === 'string' ? restartJson.Error : null,
      finishedAt: typeof restartJson.FinishedAt === 'string' ? restartJson.FinishedAt : null,
    },
  };
}

export async function writeDiagnosticSnapshot(root: string, outputPath: string): Promise<DashboardSnapshot> {
  const snapshot = await collectDashboardSnapshot(root, true, { deepAdapterProbe: true });
  const compact = {
    root: snapshot.root,
    elevated: snapshot.elevated,
    canControlService: snapshot.canControlService,
    helper: snapshot.helper,
    collectedAt: snapshot.collectedAt,
    service: snapshot.service,
    ports: {
      publicOpen: snapshot.ports.publicOpen,
      mixedOpen: snapshot.ports.mixedOpen,
      controllerOpen: snapshot.ports.controllerOpen,
    },
    network: {
      tunEnabled: snapshot.network.tunEnabled,
      tunUp: snapshot.network.tunUp,
      otherTun: snapshot.network.otherTun,
    },
    systemProxy: snapshot.systemProxy,
    http: snapshot.http,
    mode: snapshot.mode,
    node: snapshot.node,
    subscription: snapshot.subscription,
    catalog: {
      nodes: snapshot.catalog.nodes.length,
      regions: snapshot.catalog.regions.length,
    },
    lastRestart: snapshot.lastRestart,
  };
  writeJsonAtomic(outputPath, compact);
  return snapshot;
}

export interface SupervisorLaunchSpec {
  mode: 'portable' | 'node';
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function getSupervisorLaunchSpec(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  supervisorEntry: string = path.join(__dirname, 'supervisor.js'),
): SupervisorLaunchSpec {
  const portableExe = String(env.PORTABLE_EXECUTABLE_FILE || '').trim();
  if (portableExe) {
    const cleanEnv = { ...env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    return {
      mode: 'portable',
      executable: portableExe,
      args: ['--supervisor', '--root', root],
      env: cleanEnv,
    };
  }
  return {
    mode: 'node',
    executable: execPath,
    args: [supervisorEntry, '--root', root],
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  };
}

export interface GuiLaunchSpec {
  executable: string;
  args: string[];
}

/**
 * 控制台自身的启动参数。开机自启拉起控制台窗口并由窗口生命周期负责启动与停止网关服务；
 * 默认传入 --hidden 静默驻留托盘，手动启动和更新后重启不传该参数则显示主窗口。
 */
export function getGuiLaunchSpec(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  appDir: string = path.resolve(__dirname, '..', '..'),
  hidden = true,
): GuiLaunchSpec {
  const hiddenArgs = hidden ? ['--hidden'] : [];
  const portableExe = String(env.PORTABLE_EXECUTABLE_FILE || '').trim();
  if (portableExe) {
    return { executable: portableExe, args: ['--root', root, ...hiddenArgs] };
  }
  const isDevElectron = path.basename(execPath).toLowerCase() === 'electron.exe';
  return {
    executable: execPath,
    args: isDevElectron ? [appDir, '--root', root, ...hiddenArgs] : ['--root', root, ...hiddenArgs],
  };
}

export interface HelperLaunchSpec {
  executable: string;
  args: string[];
}

export function getHelperLaunchSpec(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  appDir: string = path.resolve(__dirname, '..', '..'),
): HelperLaunchSpec {
  const portableExe = String(env.PORTABLE_EXECUTABLE_FILE || '').trim();
  const executable = portableExe || execPath;
  const isDevElectron = !portableExe && path.basename(execPath).toLowerCase() === 'electron.exe';
  const args = isDevElectron
    ? [appDir, '--helper', '--root', root]
    : ['--helper', '--root', root];
  return { executable, args };
}

function runPowerShellScript(script: string, timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs },
      (err) => {
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve({ ok: true });
      },
    );
  });
}

function runElevatedPowerShellScript(script: string, timeoutMs = 30_000): Promise<{ ok: boolean; error?: string }> {
  const innerEncoded = Buffer.from(script, 'utf16le').toString('base64');
  if (isProcessElevated()) {
    return runPowerShellScript(script, timeoutMs);
  }

  return new Promise((resolve) => {
    const outer = `$ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand','${innerEncoded}') -Verb RunAs -PassThru -Wait; if ($p.ExitCode -ne 0) { exit $p.ExitCode }`;
    const outerEncoded = Buffer.from(outer, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', outerEncoded],
      { windowsHide: true, timeout: timeoutMs },
      (err) => {
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve({ ok: true });
      },
    );
  });
}

function formatPsQuotedArg(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

export async function installKiriHelperService(root: string): Promise<ActionResponse> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '后台服务模式仅支持 Windows。' };
  }
  ensureHelperSecret(root);
  // Verify any previously recorded helper via its authenticated loopback /ping
  // before reading/killing its PID; a stale helper.json from a previous boot may
  // contain a PID reused by an unrelated process.
  const prevHelperPing = await pingHelper(root, 400);

  const spec = getHelperLaunchSpec(root);
  const escapedExe = spec.executable.replace(/'/g, "''");
  const escapedRoot = root.replace(/'/g, "''");
  const argString = spec.args.map(formatPsQuotedArg).join(' ').replace(/'/g, "''");
  const killPrevLine =
    prevHelperPing.running && prevHelperPing.pid && prevHelperPing.pid > 0
      ? `$prev = Get-CimInstance Win32_Process -Filter "ProcessId=${prevHelperPing.pid}" -ErrorAction SilentlyContinue; if ($prev -and $prev.CommandLine -and $prev.CommandLine.Contains('${escapedRoot}') -and $prev.CommandLine -match '--helper') { Stop-Process -Id ${prevHelperPing.pid} -Force -ErrorAction SilentlyContinue }`
      : '';

  const script = `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    if (Get-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue) {
      Stop-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null
    }
    ${killPrevLine}
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute '${escapedExe}' -Argument '${argString}' -WorkingDirectory '${escapedRoot}'
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName '${HELPER_TASK_NAME}'
  `;

  appendRotatingLog(path.join(root, 'logs', 'gui.log'), 'Action: installHelperService');
  const res = await runElevatedPowerShellScript(script, 45_000);
  if (!res.ok) {
    return { ok: false, message: '已取消管理员授权，操作未执行。' };
  }

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const ping = await pingHelper(root, 400);
    const stillOldHelper =
      prevHelperPing.running &&
      ping.running &&
      prevHelperPing.pid !== null &&
      ping.pid === prevHelperPing.pid;
    if (ping.running && !stillOldHelper) {
      cachedHelperInstalled = true;
      return { ok: true, message: '后台服务已就绪，后续免管理员操作。' };
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  return { ok: false, message: '后台服务已注册但未能及时就绪，请重新安装后台服务。' };
}

export function buildHelperRespawnScript(
  taskName: string = HELPER_TASK_NAME,
  processName = 'Kiri',
  waitExitSeconds = 30,
  waitNewSeconds = 90,
  options: { watchPid?: number; statePath?: string; logPath?: string; sinceMs?: number } = {},
): string {
  const safeTask = taskName.replace(/'/g, "''");
  const safeProc = processName.replace(/'/g, "''");
  const exitSec = Math.max(5, Math.min(120, Math.floor(waitExitSeconds)));
  const newSec = Math.max(10, Math.min(300, Math.floor(waitNewSeconds)));
  const watchPid =
    typeof options.watchPid === 'number' && options.watchPid > 0 ? Math.floor(options.watchPid) : 0;
  const sinceMs =
    typeof options.sinceMs === 'number' && options.sinceMs > 0 ? Math.floor(options.sinceMs) : Date.now();
  const statePath = (options.statePath || '').replace(/'/g, "''");
  const logPath = (options.logPath || '').replace(/'/g, "''");

  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$watchPid = ${watchPid}`,
    `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${sinceMs}).LocalDateTime`,
    `$statePath = '${statePath}'`,
    `$logPath = '${logPath}'`,
    'function Write-RespawnLog([string]$message) {',
    '  if (-not $logPath) { return }',
    '  try {',
    "    $ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss.fff')",
    '    Add-Content -LiteralPath $logPath -Value "$ts Helper respawn watcher: $message" -ErrorAction SilentlyContinue',
    '  } catch {}',
    '}',
    `Write-RespawnLog "started (watchPid=$watchPid, task='${safeTask}')"`,
    `$waitExit = (Get-Date).AddSeconds(${exitSec})`,
    'if ($watchPid -gt 0) {',
    '  while ((Get-Date) -lt $waitExit) {',
    '    if (-not (Get-Process -Id $watchPid -ErrorAction SilentlyContinue)) { break }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '} else {',
    '  while ((Get-Date) -lt $waitExit) {',
    `    if (-not (Get-Process -Name '${safeProc}' -ErrorAction SilentlyContinue)) { break }`,
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '}',
    `$newDeadline = (Get-Date).AddSeconds(${newSec})`,
    '$sawNew = $false',
    'while ((Get-Date) -lt $newDeadline) {',
    `  $candidates = @(Get-Process -Name '${safeProc}' -ErrorAction SilentlyContinue | ForEach-Object { if ($_.Id -ne $watchPid) { try { if ($_.StartTime -ge $since) { $_ } } catch {} } })`,
    '  if ($candidates.Count -gt 0) { $sawNew = $true; break }',
    '  Start-Sleep -Milliseconds 300',
    '}',
    'Write-RespawnLog "new GUI detected=$sawNew; requesting scheduled task"',
    `$startDeadline = (Get-Date).AddSeconds(${newSec})`,
    '$attempts = 0',
    '$ready = $false',
    'while ((Get-Date) -lt $startDeadline) {',
    '  if ($statePath -and (Test-Path -LiteralPath $statePath)) {',
    '    try {',
    '      $state = Get-Content -LiteralPath $statePath -Raw -ErrorAction Stop | ConvertFrom-Json',
    '      $helperPid = [int]$state.Pid',
    '      if ($helperPid -gt 0) {',
    '        $helperProc = Get-Process -Id $helperPid -ErrorAction SilentlyContinue',
    '        if ($helperProc -and $helperProc.StartTime -ge $since) { $ready = $true; break }',
    '      }',
    '    } catch {}',
    '  }',
    '  $attempts++',
    `  Start-ScheduledTask -TaskName '${safeTask}' -ErrorAction SilentlyContinue | Out-Null`,
    '  Start-Sleep -Milliseconds 900',
    '}',
    'if ($ready) { Write-RespawnLog "helper ready after $attempts attempt(s)" } else { Write-RespawnLog "helper not confirmed after $attempts attempt(s)" }',
  ].join('\n');
}

function spawnElevatedHelperRespawnWatcher(root: string, watchPid: number): void {
  if (process.platform !== 'win32' || !isProcessElevated()) return;
  try {
    const script = buildHelperRespawnScript(HELPER_TASK_NAME, 'Kiri', 30, 90, {
      watchPid,
      statePath: getHelperStatePath(root),
      logPath: path.join(root, 'logs', 'helper.log'),
      sinceMs: Date.now(),
    });
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
  } catch {
    // Non-fatal: new version can still fall back to standard helper startup
  }
}

async function waitForHelperPing(root: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await pingHelper(root, 250)).running) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function startHelperTaskSilently(): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'unsupported platform' });
  }
  const script = `$ProgressPreference = 'SilentlyContinue'; Start-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue`;
  return runPowerShellScript(script, 8000);
}

async function ensurePrivilegedOrHelper(
  root: string,
): Promise<{ ok: true; viaHelper: boolean } | { ok: false; message: string }> {
  if (isProcessElevated()) {
    return { ok: true, viaHelper: false };
  }
  if ((await pingHelper(root, 400)).running) {
    return { ok: true, viaHelper: true };
  }
  // If KiriHelper task is already installed (e.g. right after silent auto-update or Windows login),
  // wake it through Task Scheduler without UAC and wait for it instead of prompting.
  const taskInfo = await getHelperTaskInfoAsync();
  if (taskInfo.installed) {
    cachedHelperInstalled = true;
    appendRotatingLog(path.join(root, 'logs', 'gui.log'), 'Action: startHelperTask (existing)');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const startPromise = startHelperTaskSilently();
      const ready = await waitForHelperPing(root, 2_500);
      await startPromise;
      if (ready) {
        return { ok: true, viaHelper: true };
      }
    }
    appendRotatingLog(path.join(root, 'logs', 'gui.log'), 'Action: startHelperTask timed out');
  }
  // Automatically register & start KiriHelper once on demand (single UAC, zero manual setup)
  const installed = await installKiriHelperService(root);
  if (!installed.ok) {
    return { ok: false, message: installed.message };
  }
  return { ok: true, viaHelper: true };
}

function spawnHelperUninstallCleanup(root: string): void {
  if (process.platform !== 'win32') return;
  const safeTask = HELPER_TASK_NAME.replace(/'/g, "''");
  const safeSecret = getHelperSecretPath(root).replace(/'/g, "''");
  const watchPid = process.pid;
  const script = `
    $ProgressPreference = 'SilentlyContinue'
    $ErrorActionPreference = 'SilentlyContinue'
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      if (-not (Get-Process -Id ${watchPid} -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 200
    }
    if (Get-ScheduledTask -TaskName '${safeTask}' -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName '${safeTask}' -Confirm:$false -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath '${safeSecret}') {
      Remove-Item -LiteralPath '${safeSecret}' -Force -ErrorAction SilentlyContinue
    }
  `;
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.once('error', () => undefined);
    child.unref();
  } catch {
    // Non-fatal: helper still exits, task cleanup can be retried from the console.
  }
}

function unregisterHelperTaskElevated(root: string): ActionResponse {
  try {
    const script = `
      $ErrorActionPreference = 'Stop'
      $ProgressPreference = 'SilentlyContinue'
      if (Get-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null
        Unregister-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -Confirm:$false -ErrorAction Stop
      }
    `;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15_000 },
    );
    const secretPath = getHelperSecretPath(root);
    if (fs.existsSync(secretPath)) {
      fs.unlinkSync(secretPath);
    }
    cachedHelperInstalled = false;
    return { ok: true, message: '后台服务已卸载。' };
  } catch (err) {
    return { ok: false, message: `卸载后台服务失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function uninstallKiriHelperService(root: string): Promise<ActionResponse> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '后台服务模式仅支持 Windows。' };
  }
  appendRotatingLog(path.join(root, 'logs', 'gui.log'), 'Action: uninstallHelperService');

  const ping = await pingHelper(root, 500);
  if (ping.running) {
    const res = await callHelperAction(root, '/action/uninstall', {}, 20_000);
    if (res.ok) {
      cachedHelperInstalled = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && (await pingHelper(root, 250)).running) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return res;
  }

  if (isProcessElevated()) {
    return unregisterHelperTaskElevated(root);
  }

  const script = `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    if (Get-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue) {
      Stop-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null
      Unregister-ScheduledTask -TaskName '${HELPER_TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue
    }
  `;
  const res = await runElevatedPowerShellScript(script, 30_000);
  if (!res.ok) {
    return { ok: false, message: '已取消管理员授权或卸载后台服务失败。' };
  }
  try {
    const secretPath = getHelperSecretPath(root);
    if (fs.existsSync(secretPath)) fs.unlinkSync(secretPath);
  } catch {
    // Ignore
  }
  cachedHelperInstalled = false;
  return { ok: true, message: '后台服务已卸载。' };
}

export async function runKiriHelperDaemon(
  root: string,
  options: { allowUnprivileged?: boolean; onExit?: (code: number) => void } = {},
): Promise<HelperServerHandle | null> {
  const existing = await pingHelper(root, 400);
  if (existing.running) {
    options.onExit?.(0);
    return null;
  }

  const handle = await startHelperServer({
    root,
    allowUnprivileged: options.allowUnprivileged,
    onUninstallComplete: () => {
      options.onExit?.(0);
    },
    onShutdownComplete: (info) => {
      if (info.restartAfterUpdate) {
        spawnElevatedHelperRespawnWatcher(path.resolve(root), info.watchPid);
      }
      options.onExit?.(0);
    },
    handlers: {
      start: () => startKiriService(root),
      stop: () => stopKiriService(root),
      restart: () => restartKiriService(root),
      enableAutostart: () => enableKiriAutostart(root),
      disableAutostart: () => disableKiriAutostart(root),
      saveAndApplyRules: (direct, foreign, domestic, domesticDomains, defaultRoute, sakuraViaDomestic) =>
        saveAndApplyKiriRules(
          root,
          direct,
          foreign,
          domestic,
          domesticDomains,
          defaultRoute,
          sakuraViaDomestic,
        ),
      setTunEnabled: (enabled) => setKiriTunEnabled(root, enabled),
      saveAndApplyVirtualLan: (lan) => saveAndApplyVirtualLan(root, lan),
      uninstall: async () => {
        // Never stop/unregister the scheduled task from inside the task's own
        // process; schedule cleanup to run after this helper process exits.
        spawnHelperUninstallCleanup(root);
        cachedHelperInstalled = false;
        return { ok: true, message: '后台服务已卸载。' };
      },
    },
  });

  const shutdown = () => {
    void handle.close().finally(() => {
      options.onExit?.(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (!options.allowUnprivileged) {
    void syncAutostartTasksOnHelperStart(path.resolve(root));
  }
  return handle;
}

export async function shutdownHelperForUpdate(
  root: string,
  options: { restartAfterUpdate?: boolean; watchPid?: number; skipServiceStop?: boolean } = {},
): Promise<ActionResponse> {
  const helper = await pingHelper(root, 400);
  if (!helper.running) {
    return { ok: true, message: '后台服务未在运行。' };
  }
  appendRotatingLog(path.join(root, 'logs', 'gui.log'), 'Action: shutdownHelperForUpdate');
  try {
    const res = await callHelperAction(
      root,
      '/action/shutdown',
      {
        restartAfterUpdate: Boolean(options.restartAfterUpdate),
        watchPid: options.watchPid ?? process.pid,
        skipStop: Boolean(options.skipServiceStop),
      },
      35_000,
    );
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (helper.pid && !isPidAlive(helper.pid)) {
        break;
      }
      if (!(await pingHelper(root, 200)).running) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (res.ok && (await pingHelper(root, 200)).running) {
      return { ok: false, message: '后台服务未能在限定时间内退出。' };
    }
    return res;
  } catch (err) {
    return {
      ok: false,
      message: `释放后台服务进程失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function canControlPrivilegedService(_root: string): Promise<boolean> {
  return true;
}

export async function ensureKiriServiceRunning(root: string): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  if (await probeTcpPort('127.0.0.1', settings.PublicPort, 400)) {
    return { ok: true, message: '服务已在运行。' };
  }
  return startKiriService(root);
}

export async function startKiriService(root: string): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const tunEnabled = settings.TunEnabled !== false;
  const lanEnabled = Boolean(settings.VirtualLan?.enabled);
  const needsElevation = tunEnabled || lanEnabled;

  if (needsElevation) {
    const priv = await ensurePrivilegedOrHelper(root);
    if (!priv.ok) return priv;
    if (priv.viaHelper) {
      return callHelperAction(root, '/action/start');
    }
  }

  if (tunEnabled) {
    const otherTuns = detectConflictingTunsFast(settings.TunName);
    if (otherTuns.length > 0) {
      return {
        ok: false,
        message: `检测到其他正在运行的 TUN（${otherTuns.join(', ')}），请先关闭其他代理软件的 TUN 模式，或先关闭 Kiri 的 TUN 开关仅使用本地代理。`,
      };
    }
  }

  const logPath = path.join(root, 'logs', 'gui.log');
  appendRotatingLog(logPath, `Action: startService (tun=${tunEnabled})`);

  const spec = getSupervisorLaunchSpec(root);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(spec.executable, spec.args, {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: spec.env,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendRotatingLog(logPath, `Action: startService spawn failed: ${msg}`);
    return { ok: false, message: `启动服务失败：${msg}` };
  }
  child.once('error', (err) => {
    appendRotatingLog(logPath, `Action: startService spawn error: ${err.message}`);
  });
  child.unref();

  return {
    ok: true,
    message: tunEnabled ? '已请求启动服务（TUN 模式），状态会自动刷新。' : '已启动本地代理服务（无 TUN 模式），状态会自动刷新。',
  };
}

export async function stopKiriService(root: string): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const tunEnabled = settings.TunEnabled !== false;
  const lanEnabled = Boolean(settings.VirtualLan?.enabled);

  // 只在 helper 已在运行时借它执行；不为了停止服务去安装 helper（退出流程不应再弹 UAC）。
  // helper 进程自身（无论是否提权）走下面的直接停止路径，避免 HTTP 自我调用。
  const helperState = readJsonSafe<{ Pid?: number }>(getHelperStatePath(root), {});
  const helperIsSelf = helperState.Pid === process.pid;
  if ((tunEnabled || lanEnabled) && !isProcessElevated() && !helperIsSelf) {
    const helper = await pingHelper(root, 300);
    if (helper.running) {
      const res = await callHelperAction(root, '/action/stop');
      if (res.ok) {
        await disableWindowsSystemProxy(settings.PublicPort, true).catch(() => undefined);
      }
      return res;
    }
  }

  const stopPath = path.join(root, 'state', 'service.stop');
  const statusPath = path.join(root, 'state', 'status.json');
  appendRotatingLog(path.join(root, 'logs', 'gui.log'), 'Action: stopService');

  writeTextAtomic(stopPath, 'stop\n');

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = readJsonSafe<{ Phase?: string; SupervisorPid?: number; UpdatedAt?: string }>(
      statusPath,
      {},
    );
    const portOpen = await probeTcpPort('127.0.0.1', settings.PublicPort, 200);
    const staleStatus = isTimestampBeforeBoot(status.UpdatedAt);
    const supervisorAlive = !staleStatus && isPidAlive(status.SupervisorPid);
    if (!portOpen && (!supervisorAlive || status.Phase === 'stopped' || staleStatus)) {
      await disableWindowsSystemProxy(settings.PublicPort, true).catch(() => undefined);
      return { ok: true, message: '服务已停止。' };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { ok: false, message: '等待服务停止超时，请稍后重试。' };
}

export async function restartKiriService(root: string): Promise<ActionResponse> {
  const settingsCheck = loadSettings(root, false);
  const tunEnabled = settingsCheck.TunEnabled !== false;
  const lanEnabled = Boolean(settingsCheck.VirtualLan?.enabled);
  if (tunEnabled || lanEnabled) {
    const priv = await ensurePrivilegedOrHelper(root);
    if (!priv.ok) return priv;
    if (priv.viaHelper) {
      return callHelperAction(root, '/action/restart');
    }
  }
  const startedAt = new Date().toISOString();
  const restartFile = path.join(root, 'state', 'service-restart.json');
  const statusFile = path.join(root, 'state', 'status.json');
  const prevStatus = readJsonSafe<{ CorePid?: number; GatewayPid?: number }>(statusFile, {});

  writeJsonAtomic(restartFile, { Ok: false, Phase: 'stopping', StartedAt: startedAt });
  const stopRes = await stopKiriService(root);
  if (!stopRes.ok) {
    writeJsonAtomic(restartFile, {
      Ok: false,
      Phase: 'failed',
      Error: stopRes.message,
      StartedAt: startedAt,
      FinishedAt: new Date().toISOString(),
    });
    return stopRes;
  }

  writeJsonAtomic(restartFile, { Ok: false, Phase: 'starting', StartedAt: startedAt });
  const startRes = await startKiriService(root);
  if (!startRes.ok) {
    writeJsonAtomic(restartFile, {
      Ok: false,
      Phase: 'failed',
      Error: startRes.message,
      StartedAt: startedAt,
      FinishedAt: new Date().toISOString(),
    });
    return startRes;
  }

  const settings = loadSettings(root, false);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const st = readJsonSafe<{ Phase?: string; CorePid?: number; GatewayPid?: number }>(statusFile, {});
    const [pubOk, ctrlOk] = await Promise.all([
      probeTcpPort('127.0.0.1', settings.PublicPort, 400),
      probeTcpPort('127.0.0.1', settings.ControllerPort, 400),
    ]);
    if (st.Phase === 'running' && pubOk && ctrlOk) {
      writeJsonAtomic(restartFile, {
        Ok: true,
        Phase: 'running',
        PreviousCorePid: prevStatus.CorePid ?? null,
        CorePid: st.CorePid ?? null,
        PreviousGatewayPid: prevStatus.GatewayPid ?? null,
        GatewayPid: st.GatewayPid ?? null,
        StartedAt: startedAt,
        FinishedAt: new Date().toISOString(),
      });
      return { ok: true, message: '服务已完整重启。' };
    }
    if (st.Phase === 'blocked') {
      const msg = '重启被其他正在运行的 TUN 阻塞。';
      writeJsonAtomic(restartFile, {
        Ok: false,
        Phase: 'failed',
        Error: msg,
        StartedAt: startedAt,
        FinishedAt: new Date().toISOString(),
      });
      return { ok: false, message: msg };
    }
    await new Promise((r) => setTimeout(r, 600));
  }

  const timeoutMsg = '等待服务恢复运行超时，请稍后重试。';
  writeJsonAtomic(restartFile, {
    Ok: false,
    Phase: 'failed',
    Error: timeoutMsg,
    StartedAt: startedAt,
    FinishedAt: new Date().toISOString(),
  });
  return { ok: false, message: timeoutMsg };
}

export async function restartGatewayWorkerOnly(root: string): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const gatewayFile = path.join(root, 'state', 'gateway.json');
  const reqFile = path.join(root, 'state', 'gateway-restart.request');
  const resultFile = path.join(root, 'state', 'gateway-restart.json');

  const before = readJsonSafe<{ Pid?: number; StartTicks?: string }>(gatewayFile, {});
  if (!before.Pid) {
    return { ok: false, message: '网关进程当前未运行，请先启动服务。' };
  }

  writeJsonAtomic(reqFile, {
    Pid: before.Pid,
    StartTicks: before.StartTicks ?? '',
    RequestedAt: new Date().toISOString(),
  });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const after = readJsonSafe<{ Pid?: number }>(gatewayFile, {});
    if (after.Pid && after.Pid !== before.Pid) {
      const ready = await probeTcpPort('127.0.0.1', settings.PublicPort, 500);
      if (ready) {
        writeJsonAtomic(resultFile, {
          Ok: true,
          PreviousPid: before.Pid,
          Pid: after.Pid,
          At: new Date().toISOString(),
        });
        return { ok: true, message: '网关进程已重启，TUN 未受影响。' };
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  writeJsonAtomic(resultFile, {
    Ok: false,
    PreviousPid: before.Pid,
    Error: 'timeout waiting for gateway worker restart',
    At: new Date().toISOString(),
  });
  return { ok: false, message: '重启网关进程超时，请检查服务是否正在运行。' };
}

const PROXY_MODE_LABELS: Record<ProxyMode, string> = {
  Rule: '规则分流',
  Direct: '全部直连',
  Domestic: '国内代理',
  Foreign: '海外代理',
};

export async function setKiriProxyMode(root: string, mode: ProxyMode): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const domesticConfigured = Boolean(
    settings.DomesticUpstream && String(settings.DomesticUpstream.type || '').trim(),
  );
  const domesticDomainsList = Array.isArray(settings.DomesticDomains) ? settings.DomesticDomains : [];
  const effectiveDefaultRoute = normalizeDefaultRoute(settings.DefaultRoute, domesticConfigured);
  if (mode === 'Domestic' && !domesticConfigured) {
    return { ok: false, message: '请先在线路配置中填写国内代理。' };
  }

  writeTextAtomic(path.join(root, 'state', 'proxy-mode.txt'), `${mode}\n`);
  const modePath = path.join(root, 'state', 'mode.json');
  const existingMode = readJsonSafe<Record<string, unknown>>(modePath, {});
  writeJsonAtomic(modePath, { ...existingMode, mode });
  const label = PROXY_MODE_LABELS[mode] || mode;

  const secret = readTextSafe(path.join(root, 'state', 'controller-secret.txt'), '').trim();
  if (secret) {
    const ctrl = new ControllerClient(settings.ControllerPort, secret);
    try {
      const ok = await ctrl.setMode(mode, 3000);
      if (ok) {
        return { ok: true, message: `代理模式已切换为${label}。` };
      }
    } catch {
      // Service may not be running yet; persisted for next startup
    }
  }
  return { ok: true, message: `已保存为${label}（服务启动后自动生效）。` };
}

export async function setKiriTunEnabled(root: string, enabled: boolean): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const wasTunEnabled = settings.TunEnabled !== false;
  const statusPath = path.join(root, 'state', 'status.json');
  const status = readJsonSafe<{ Phase?: string }>(statusPath, {});
  const isRunning =
    status.Phase === 'running' ||
    status.Phase === 'blocked' ||
    (await probeTcpPort('127.0.0.1', settings.PublicPort, 300));

  const needsHelper = enabled || (isRunning && wasTunEnabled);
  if (needsHelper) {
    const priv = await ensurePrivilegedOrHelper(root);
    if (!priv.ok) return priv;
    if (priv.viaHelper) {
      return callHelperAction(root, '/action/tun', { enabled });
    }
  }

  updateLocalSettings(root, { TunEnabled: enabled });
  appendRotatingLog(path.join(root, 'logs', 'gui.log'), `Action: setTunEnabled(${enabled})`);

  if (!enabled && isRunning && wasTunEnabled) {
    // Turning TUN off does not need a privilege change; let the running
    // supervisor reload its core into proxy-only mode instead of restarting.
    writeTextAtomic(path.join(root, 'state', 'core-reload.request'), 'reload\n');
    return { ok: true, message: '已关闭 TUN 模式，正在切换为本地代理。' };
  }

  if (enabled && isRunning && !wasTunEnabled) {
    // If the running supervisor already has administrator rights, it can
    // recreate the core in TUN mode without restarting the whole service.
    const runtime = readJsonSafe<{ Elevated?: boolean }>(path.join(root, 'state', 'runtime.json'), {});
    if (runtime.Elevated === true) {
      writeTextAtomic(path.join(root, 'state', 'core-reload.request'), 'reload\n');
      return { ok: true, message: '已开启 TUN 模式，正在切换。' };
    }
  }

  if (isRunning) {
    const restartRes = await restartKiriService(root);
    if (!restartRes.ok) {
      return restartRes;
    }
    return {
      ok: true,
      message: enabled ? '已开启 TUN 模式并重启生效。' : '已关闭 TUN 模式，当前以本地代理模式运行。',
    };
  }

  if (enabled) {
    const startRes = await startKiriService(root);
    if (!startRes.ok) return startRes;
    return { ok: true, message: '已开启 TUN 模式并启动服务。' };
  }

  return {
    ok: true,
    message: '已关闭 TUN 模式，现在普通权限即可启动本地代理。',
  };
}

const UPDATE_RESTORE_SYSTEM_PROXY_FILE = 'update-restore-system-proxy.json';
const UPDATE_RESTORE_SYSTEM_PROXY_MAX_AGE_MS = 15 * 60_000;

export function getUpdateRestoreSystemProxyPath(root: string): string {
  return path.join(root, 'state', UPDATE_RESTORE_SYSTEM_PROXY_FILE);
}

export async function recordSystemProxyRestoreBeforeUpdate(
  root: string,
  deps: {
    getSystemProxy?: (publicPort: number) => Promise<SystemProxyStatus>;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const settings = loadSettings(root, false);
  const getProxy = deps.getSystemProxy ?? getWindowsSystemProxyAsync;
  const status = await getProxy(settings.PublicPort);
  const flagPath = getUpdateRestoreSystemProxyPath(root);
  if (!status.ownedByKiri) {
    try {
      if (fs.existsSync(flagPath)) fs.unlinkSync(flagPath);
    } catch {
      // Ignore
    }
    return false;
  }
  writeJsonAtomic(flagPath, {
    restore: true,
    publicPort: settings.PublicPort,
    recordedAt: (deps.now ?? Date.now)(),
  });
  appendRotatingLog(
    path.join(root, 'logs', 'gui.log'),
    `Action: recordSystemProxyRestore (before update, 127.0.0.1:${settings.PublicPort})`,
  );
  return true;
}

export async function restoreSystemProxyAfterUpdateIfNeeded(
  root: string,
  deps: {
    getSystemProxy?: (publicPort: number) => Promise<SystemProxyStatus>;
    enableSystemProxy?: (publicPort: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<{
  restored: boolean;
  skippedReason?: 'no-marker' | 'expired' | 'foreign-proxy' | 'already-enabled' | 'error';
}> {
  const flagPath = getUpdateRestoreSystemProxyPath(root);
  if (!fs.existsSync(flagPath)) {
    return { restored: false, skippedReason: 'no-marker' };
  }
  const data = readJsonSafe<{ restore?: boolean; recordedAt?: number } | null>(flagPath, null);
  try {
    fs.unlinkSync(flagPath);
  } catch {
    // Ignore
  }
  if (!data?.restore) {
    return { restored: false, skippedReason: 'no-marker' };
  }
  const now = (deps.now ?? Date.now)();
  if (typeof data.recordedAt === 'number' && now - data.recordedAt > UPDATE_RESTORE_SYSTEM_PROXY_MAX_AGE_MS) {
    return { restored: false, skippedReason: 'expired' };
  }

  const settings = loadSettings(root, false);
  const getProxy = deps.getSystemProxy ?? getWindowsSystemProxyAsync;
  const enableProxy = deps.enableSystemProxy ?? enableWindowsSystemProxy;
  try {
    const current = await getProxy(settings.PublicPort);
    if (current.enabled) {
      if (current.ownedByKiri) {
        return { restored: false, skippedReason: 'already-enabled' };
      }
      appendRotatingLog(
        path.join(root, 'logs', 'gui.log'),
        `Action: restoreSystemProxy skipped (foreign proxy: ${current.server || 'unknown'})`,
      );
      return { restored: false, skippedReason: 'foreign-proxy' };
    }
    await enableProxy(settings.PublicPort);
    appendRotatingLog(
      path.join(root, 'logs', 'gui.log'),
      `Action: restoreSystemProxy (after update, 127.0.0.1:${settings.PublicPort})`,
    );
    return { restored: true };
  } catch (err) {
    appendRotatingLog(
      path.join(root, 'logs', 'gui.log'),
      `Action: restoreSystemProxy (after update) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { restored: false, skippedReason: 'error' };
  }
}

export async function setKiriSystemProxy(root: string, enabled: boolean): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  appendRotatingLog(path.join(root, 'logs', 'gui.log'), `Action: setSystemProxy(${enabled})`);
  try {
    if (enabled) {
      await enableWindowsSystemProxy(settings.PublicPort);
      const portOpen = await probeTcpPort('127.0.0.1', settings.PublicPort, 300);
      return {
        ok: true,
        message: portOpen
          ? `Windows 系统代理已开启（127.0.0.1:${settings.PublicPort}）。`
          : `Windows 系统代理已开启（127.0.0.1:${settings.PublicPort}），请确保 Kiri 服务已启动。`,
      };
    }
    const res = await disableWindowsSystemProxy(settings.PublicPort, true);
    if (res.skippedForeign) {
      return {
        ok: true,
        message: '当前系统代理由其他软件管理，Kiri 未修改它。',
      };
    }
    return { ok: true, message: 'Windows 系统代理已关闭。' };
  } catch (err) {
    return {
      ok: false,
      message: `设置系统代理失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function buildAutostartTaskScript(
  root: string,
  spec: GuiLaunchSpec = getGuiLaunchSpec(root),
  taskName: string = AUTOSTART_TASK_NAME,
): string {
  // 开机自启拉起控制台窗口（--hidden 静默驻留托盘）；网关服务随窗口启动、随窗口关闭而停止。
  const escapedRoot = root.replace(/'/g, "''");
  const escapedExe = spec.executable.replace(/'/g, "''");
  const argString = spec.args.map((arg) => `"${arg.replace(/"/g, '""')}"`).join(' ').replace(/'/g, "''");
  const actionLine = `$action = New-ScheduledTaskAction -Execute '${escapedExe}' -Argument '${argString}' -WorkingDirectory '${escapedRoot}'`;
  return `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    ${actionLine}
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName '${taskName}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  `;
}

export function buildBackgroundTaskScript(
  root: string,
  spec: SupervisorLaunchSpec = getSupervisorLaunchSpec(root),
  taskName: string = BACKGROUND_TASK_NAME,
): string {
  const quotePs = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const envLines: string[] = [];
  if (spec.env?.ELECTRON_RUN_AS_NODE) {
    envLines.push(`$env:ELECTRON_RUN_AS_NODE = ${quotePs(spec.env.ELECTRON_RUN_AS_NODE)}`);
  }
  const argumentString = spec.args.map((arg) => `"${arg.replace(/"/g, '\\"')}"`).join(' ');
  const launchLine = [
    `$child = Start-Process -FilePath ${quotePs(spec.executable)} -ArgumentList ${quotePs(argumentString)} -WorkingDirectory ${quotePs(root)} -WindowStyle Hidden -PassThru -Wait`,
    'exit $child.ExitCode',
  ].join('\n');
  const inner = [
    "$ErrorActionPreference = 'Stop'",
    ...envLines,
    launchLine,
  ].join('\n');
  const encoded = Buffer.from(inner, 'utf16le').toString('base64');
  const safeRoot = root.replace(/'/g, "''");
  const safeTask = taskName.replace(/'/g, "''");
  return `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $psExe = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $psExe -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encoded}' -WorkingDirectory '${safeRoot}'
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName '${safeTask}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  `;
}

async function syncAutostartTasksOnHelperStart(root: string): Promise<void> {
  if (process.platform !== 'win32' || !isProcessElevated()) return;
  try {
    const info = await getAutostartInfoAsync();
    if (!info.installed || !info.enabled) return;
    const script = `${buildAutostartTaskScript(root)}\n${buildBackgroundTaskScript(root)}`;
    const res = await runPowerShellScript(script, 30_000);
    appendRotatingLog(
      path.join(root, 'logs', 'helper.log'),
      res.ok
        ? 'Autostart tasks synced (console + boot background).'
        : `Autostart tasks sync failed: ${res.error ?? 'unknown error'}`,
    );
  } catch (err) {
    appendRotatingLog(
      path.join(root, 'logs', 'helper.log'),
      `Autostart tasks sync failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function enableKiriAutostart(root: string): Promise<ActionResponse> {
  const priv = await ensurePrivilegedOrHelper(root);
  if (!priv.ok) return priv;
  if (priv.viaHelper) {
    return callHelperAction(root, '/action/autostart/enable');
  }
  const script = `${buildAutostartTaskScript(root)}\n${buildBackgroundTaskScript(root)}`;
  const res = await runPowerShellScript(script, 20_000);
  if (!res.ok) {
    return { ok: false, message: `注册开机自启失败：${res.error ?? '未知错误'}` };
  }
  return { ok: true, message: '开机自启已启用（后台服务随系统启动，登录后静默驻留托盘）。' };
}

export async function disableKiriAutostart(root: string): Promise<ActionResponse> {
  const priv = await ensurePrivilegedOrHelper(root);
  if (!priv.ok) return priv;
  if (priv.viaHelper) {
    return callHelperAction(root, '/action/autostart/disable');
  }
  const script = `
      if (Get-ScheduledTask -TaskName '${AUTOSTART_TASK_NAME}' -ErrorAction SilentlyContinue) {
        Disable-ScheduledTask -TaskName '${AUTOSTART_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null
      }
      if (Get-ScheduledTask -TaskName '${BACKGROUND_TASK_NAME}' -ErrorAction SilentlyContinue) {
        Disable-ScheduledTask -TaskName '${BACKGROUND_TASK_NAME}' -ErrorAction SilentlyContinue | Out-Null
      }
    `;
  const res = await runPowerShellScript(script, 10_000);
  if (!res.ok) {
    return { ok: false, message: `关闭开机自启失败：${res.error ?? '未知错误'}` };
  }
  return { ok: true, message: '开机自启已关闭。' };
}

export async function importKiriSubscription(root: string, url: string): Promise<ActionResponse> {
  try {
    const res = await importSubscriptionUrl(root, url);
    appendRotatingLog(path.join(root, 'logs', 'gui.log'), `Subscription imported: ${res.count} nodes`);
    return { ok: true, message: `订阅已导入，共 ${res.count} 个可用节点。` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendRotatingLog(path.join(root, 'logs', 'gui.log'), `Subscription import failed: ${msg}`);
    return { ok: false, message: `导入订阅失败：${msg}` };
  }
}

export async function refreshKiriSubscription(root: string): Promise<ActionResponse> {
  const res = await updateSubscription(root, { force: true });
  if (res.ok) {
    appendRotatingLog(path.join(root, 'logs', 'gui.log'), `Subscription refreshed: ${res.count} nodes`);
    return { ok: true, message: `订阅已刷新，共 ${res.count} 个节点。` };
  }
  const msg = res.error || '刷新失败';
  appendRotatingLog(path.join(root, 'logs', 'gui.log'), `Subscription refresh failed: ${msg}`);
  return { ok: false, message: `刷新订阅失败：${msg}` };
}

export async function selectKiriManualNode(root: string, tag: string): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const outbounds = readJsonSafe<OutboundsPayload | null>(
    path.join(root, 'state', 'sakura-outbounds.json'),
    null,
  );
  if (!outbounds?.region_groups) {
    return { ok: false, message: '尚未导入订阅节点列表。' };
  }

  let groupTag = '';
  let regionName = '';
  let runtimeName: string | null = null;
  for (const [rName, info] of Object.entries(outbounds.region_groups)) {
    if (info.nodes.includes(tag)) {
      groupTag = info.group;
      regionName = rName;
      break;
    }
  }
  if (!groupTag) {
    const runtime = loadRuntimeOutbounds(root);
    const runtimeNode = runtime?.nodes.find((node) => node.tag === tag);
    if (runtime && runtimeNode) {
      groupTag = runtime.group;
      regionName = runtime.region;
      runtimeName = runtime.names[tag] || runtimeNode.tag;
    }
  }
  if (!groupTag) {
    return { ok: false, message: `未找到节点：${tag}` };
  }

  const currentSel = loadSelectionState(root, settings);
  saveSelectionState(root, 'manual', currentSel.scope, tag);

  const secret = readTextSafe(path.join(root, 'state', 'controller-secret.txt'), '').trim();
  let applied = false;
  let error = '';
  if (!secret) {
    error = '控制器密钥不可用，服务可能未运行';
  } else {
    const ctrl = new ControllerClient(settings.ControllerPort, secret);
    try {
      const groupOk = await ctrl.setSelector(groupTag, tag, 3000);
      if (!groupOk) {
        error = `设置节点组 ${groupTag} 失败`;
      } else {
        const sakuraOk = await ctrl.setSelector('sakura', groupTag, 3000);
        if (!sakuraOk) error = '设置 sakura 选择器失败';
        else applied = true;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  const nodeName = runtimeName || outbounds.names?.[tag] || tag;
  writeJsonAtomic(path.join(root, 'state', 'sakura-selection.json'), {
    ok: applied,
    selection_mode: 'manual',
    auto_scope: currentSel.scope,
    regions: settings.SakuraSelectionRegions,
    region: regionName,
    group: groupTag,
    tag,
    active_tag: tag,
    name: nodeName,
    manual: true,
    applied,
    ...(applied ? {} : { error }),
    tested_at: new Date().toISOString(),
  });

  if (!applied) {
    return { ok: false, message: `已保存手动节点 ${nodeName}，但应用到核心失败：${error}。` };
  }
  return { ok: true, message: `已切换到节点：${nodeName}` };
}

export async function applyKiriAutoSelection(
  root: string,
  scope: 'regions' | 'all',
  scanNow: boolean,
): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  saveSelectionState(root, 'auto', scope, '');

  if (scanNow) {
    try {
      const selector = new LatencySelector(root, settings);
      const chosen = await selector.selectOnce({ apply: true });
      if (chosen) {
        return { ok: true, message: `自动扫描完成，已切换至 ${chosen.name}（${chosen.delay} ms）。` };
      }
      return { ok: false, message: '未找到可用的自动优选节点，请确认服务已运行。' };
    } catch (err) {
      return { ok: false, message: `自动扫描失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  return { ok: true, message: '节点自动选择模式已应用。' };
}

export async function probeSingleNodeDelay(root: string, tag: string): Promise<NodeDelayResult> {
  const settings = loadSettings(root, false);
  const secret = readTextSafe(path.join(root, 'state', 'controller-secret.txt'), '').trim();
  if (!secret) {
    return { tag, status: 'error', delayMs: null, hint: '无法读取 controller secret（服务可能未启动）' };
  }
  const ctrl = new ControllerClient(settings.ControllerPort, secret);
  const result = await ctrl.probeDelay(tag, NODE_DELAY_PROBE_URL, NODE_DELAY_PROBE_TIMEOUT_MS);
  const cached = recordNodeDelayResult(root, result);
  return cached ? { ...result, timestamp: cached.timestamp } : result;
}

const activeNodeProbeControllers = new Set<AbortController>();

export function cancelNodeDelayProbe(): ActionResponse {
  for (const controller of activeNodeProbeControllers) {
    controller.abort();
  }
  activeNodeProbeControllers.clear();
  return { ok: true, message: '已停止测速。' };
}

export async function probeNodeDelays(
  root: string,
  tags: string[],
  externalSignal?: AbortSignal,
): Promise<NodeDelayResult[]> {
  const unique = Array.from(new Set(tags.map((tag) => String(tag || '').trim()).filter(Boolean)));
  if (unique.length === 0 || externalSignal?.aborted) return [];

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  activeNodeProbeControllers.add(controller);

  try {
    let warmResults: Record<string, NodeDelayResult> | null = null;
    try {
      warmResults = await probeWarmNodeDelays(root, unique, {
        timeoutMs: NODE_DELAY_PROBE_TIMEOUT_MS,
        concurrency: 8,
        signal: controller.signal,
      });
    } catch {
      warmResults = null;
    }

    const warmOkList: NodeDelayResult[] = [];
    if (warmResults) {
      for (const tag of unique) {
        const warm = warmResults[tag];
        if (warm && warm.status === 'ok' && warm.delayMs !== null) {
          warmOkList.push(warm);
        }
      }
    }
    const batchCached = warmOkList.length > 0 ? recordNodeDelayResultsBatch(root, warmOkList) : {};

    if (controller.signal.aborted) {
      return warmOkList.map((warm) => {
        const cached = batchCached[warm.tag];
        return cached ? { ...warm, timestamp: cached.timestamp } : warm;
      });
    }

    const results: NodeDelayResult[] = [];
    for (const tag of unique) {
      if (controller.signal.aborted) break;
      const warm = warmResults?.[tag];
      if (warm) {
        const cached = batchCached[tag];
        results.push(cached ? { ...warm, timestamp: cached.timestamp } : warm);
        continue;
      }
      results.push(await probeSingleNodeDelay(root, tag));
    }
    return results;
  } finally {
    activeNodeProbeControllers.delete(controller);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function saveKiriRules(
  root: string,
  directDomains: string[],
  foreignDomains: string[],
  domesticUpstream?: Record<string, unknown>,
  domesticDomains?: string[],
  defaultRoute?: DefaultRoute,
  sakuraViaDomestic?: boolean,
): ActionResponse {
  try {
    const cleanDirect = validateDomainList(directDomains, '直连域名');
    const cleanForeign = validateDomainList(foreignDomains, '国外分流域名');
    const patch: Record<string, unknown> = {
      DirectDomains: cleanDirect,
      ForeignDomains: cleanForeign,
    };
    let cleanDomesticCount = 0;
    if (domesticDomains !== undefined) {
      const cleanDomestic = validateDomainList(domesticDomains, '国内代理域名');
      patch.DomesticDomains = cleanDomestic;
      cleanDomesticCount = cleanDomestic.length;
    }
    if (defaultRoute !== undefined) {
      if (
        defaultRoute !== 'direct' &&
        defaultRoute !== 'domestic' &&
        defaultRoute !== 'foreign' &&
        defaultRoute !== 'geoip'
      ) {
        throw new Error(`无效的兜底路由策略：${String(defaultRoute)}`);
      }
      patch.DefaultRoute = defaultRoute;
    }
    if (domesticUpstream !== undefined) {
      if (typeof domesticUpstream !== 'object' || domesticUpstream === null || Array.isArray(domesticUpstream)) {
        throw new Error('国内代理配置格式无效。');
      }
      const typeVal = String(domesticUpstream.type || '').trim();
      if (typeVal.toLowerCase() === 'shadowsocks') {
        throw new Error('国内代理已不再支持 Shadowsocks，请改用 VLESS 或 Trojan。');
      }
      if (typeVal === 'selector' || typeVal === 'urltest') {
        throw new Error('国内代理只支持单条服务器配置。');
      }
      patch.DomesticUpstream = domesticUpstream;
    }
    if (sakuraViaDomestic !== undefined) {
      if (typeof sakuraViaDomestic !== 'boolean') {
        throw new Error('节点经国内代理拨号开关状态无效。');
      }
      if (sakuraViaDomestic) {
        const current = loadSettings(root, false);
        const effectiveDomestic =
          domesticUpstream !== undefined ? domesticUpstream : current.DomesticUpstream;
        if (!effectiveDomestic || !String(effectiveDomestic.type || '').trim()) {
          throw new Error('请先配置国内代理，再开启「节点经国内代理拨号」。');
        }
      }
      patch.SakuraViaDomestic = sakuraViaDomestic;
    }
    updateLocalSettings(root, patch);
    appendRotatingLog(
      path.join(root, 'logs', 'gui.log'),
      `Rules saved: direct=${cleanDirect.length}, domestic=${cleanDomesticCount}, foreign=${cleanForeign.length}, default=${defaultRoute ?? '(unchanged)'}, viaDomestic=${sakuraViaDomestic ?? '(unchanged)'}`,
    );
    return { ok: true, message: '规则已保存。' };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function waitForCoreReload(
  root: string,
  controllerPort: number,
  previousCorePid: number | null,
  timeoutMs: number,
): Promise<boolean> {
  const statusPath = path.join(root, 'state', 'status.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readJsonSafe<{ Phase?: string; CorePid?: number }>(statusPath, {});
    const phase = typeof status.Phase === 'string' ? status.Phase : '';
    const corePid = typeof status.CorePid === 'number' ? status.CorePid : null;
    if (phase === 'running' && corePid !== null && corePid !== previousCorePid) {
      if (await probeTcpPort('127.0.0.1', controllerPort, 300)) {
        return true;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

export async function saveAndApplyKiriRules(
  root: string,
  directDomains: string[],
  foreignDomains: string[],
  domesticUpstream?: Record<string, unknown>,
  domesticDomains?: string[],
  defaultRoute?: DefaultRoute,
  sakuraViaDomestic?: boolean,
): Promise<ActionResponse> {
  const settings = loadSettings(root, false);
  const tunEnabled = settings.TunEnabled !== false;
  const lanEnabled = Boolean(settings.VirtualLan?.enabled);
  if (tunEnabled || lanEnabled) {
    const priv = await ensurePrivilegedOrHelper(root);
    if (!priv.ok) return priv;
    if (priv.viaHelper) {
      return callHelperAction(root, '/action/rules/save-and-apply', {
        directDomains,
        foreignDomains,
        domesticUpstream,
        domesticDomains,
        defaultRoute,
        sakuraViaDomestic,
      });
    }
  }
  const saved = saveKiriRules(
    root,
    directDomains,
    foreignDomains,
    domesticUpstream,
    domesticDomains,
    defaultRoute,
    sakuraViaDomestic,
  );
  if (!saved.ok) return saved;
  const status = readJsonSafe<{ Phase?: string }>(path.join(root, 'state', 'status.json'), {});
  const serviceActive =
    (Boolean(status.Phase) && status.Phase !== 'stopped') ||
    (await probeTcpPort('127.0.0.1', settings.PublicPort, 300));
  if (!serviceActive) {
    return { ok: true, message: '规则已保存，服务启动后生效。' };
  }
  const before = readJsonSafe<{ CorePid?: number }>(path.join(root, 'state', 'status.json'), {});
  const previousCorePid = typeof before.CorePid === 'number' ? before.CorePid : null;
  writeTextAtomic(path.join(root, 'state', 'core-reload.request'), 'reload\n');
  const reloaded = await waitForCoreReload(root, settings.ControllerPort, previousCorePid, 15_000);
  return { ok: true, message: reloaded ? '规则已应用。' : '规则已应用，核心正在重新加载。' };
}

export function shouldReloadMainCoreForVirtualLanChange(
  tunEnabled: boolean,
  previousLan: VirtualLanSettings,
  nextLan: VirtualLanSettings,
): boolean {
  if (!tunEnabled) return false;
  if (previousLan.enabled !== nextLan.enabled) return true;
  if (!nextLan.enabled) return false;
  if (previousLan.subnetCidr !== nextLan.subnetCidr) return true;
  if (previousLan.transport !== nextLan.transport) return true;
  if (nextLan.transport === 'direct' && previousLan.directAddress !== nextLan.directAddress) {
    return true;
  }
  return false;
}

export async function saveAndApplyVirtualLan(
  root: string,
  rawLan: VirtualLanSettings,
): Promise<ActionResponse> {
  let clean: VirtualLanSettings;
  try {
    clean = validateVirtualLanSettings(rawLan);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const settings = loadSettings(root, false);
  const reservedPorts = new Set([
    settings.PublicPort,
    settings.MixedPort,
    settings.DnsPort,
    settings.ControllerPort,
  ]);
  if (reservedPorts.has(clean.relayPort) || reservedPorts.has(clean.rpcPort)) {
    return { ok: false, message: '虚拟局域网端口不能与 Kiri 网关或核心端口冲突。' };
  }
  const needsDomestic = virtualLanNeedsDomestic(clean);
  const hasDomestic = Boolean(settings.DomesticUpstream && String(settings.DomesticUpstream.type || '').trim());
  if (clean.enabled && needsDomestic && !hasDomestic) {
    return { ok: false, message: '请先配置「国内代理」（Reality 通道），虚拟局域网依赖它进行纯中转。' };
  }
  if (clean.enabled && !fs.existsSync(resolveEasyTierCoreBinary(root))) {
    return { ok: false, message: '未找到内置 easytier-core.exe，请先执行 npm run install:core。' };
  }

  const previousLan = normalizeVirtualLanSettings(settings.VirtualLan);
  const wasEnabled = Boolean(settings.VirtualLan?.enabled);
  const status = readJsonSafe<{ Phase?: string }>(path.join(root, 'state', 'status.json'), {});
  const isRunning =
    (Boolean(status.Phase) && status.Phase !== 'stopped') ||
    (await probeTcpPort('127.0.0.1', settings.PublicPort, 300));

  const needsHelper = clean.enabled || (isRunning && wasEnabled);
  if (needsHelper) {
    const priv = await ensurePrivilegedOrHelper(root);
    if (!priv.ok) return priv;
    if (priv.viaHelper) {
      return callHelperAction(root, '/action/lan/save-and-apply', { lan: clean });
    }
  }

  updateLocalSettings(root, { VirtualLan: clean });
  appendRotatingLog(
    path.join(root, 'logs', 'gui.log'),
    `Action: saveAndApplyVirtualLan(enabled=${clean.enabled}, transport=${clean.transport}, network=${clean.networkName})`,
  );

  if (!isRunning) {
    if (clean.enabled) {
      const startRes = await startKiriService(root);
      if (!startRes.ok) return startRes;
      return { ok: true, message: '虚拟局域网配置已保存并启动服务。' };
    }
    return { ok: true, message: '虚拟局域网配置已保存。' };
  }

  if (clean.enabled) {
    const runtime = readJsonSafe<{ Elevated?: boolean }>(path.join(root, 'state', 'runtime.json'), {});
    if (runtime.Elevated !== true) {
      const restartRes = await restartKiriService(root);
      if (!restartRes.ok) return restartRes;
      return { ok: true, message: '虚拟局域网已启用并重启服务生效。' };
    }
  }

  // Only reload the main core when TUN is enabled and its TUN exclusion inputs
  // changed (enable/disable, subnet CIDR, direct vs relay transport, or direct
  // server address). Pure system-proxy mode has no TUN adapter, so toggling or
  // tuning Virtual LAN never reloads the main proxy core.
  const tunEnabled = settings.TunEnabled !== false;
  if (shouldReloadMainCoreForVirtualLanChange(tunEnabled, previousLan, clean)) {
    writeTextAtomic(path.join(root, 'state', 'core-reload.request'), 'reload\n');
  }
  writeTextAtomic(path.join(root, 'state', 'lan-reload.request'), 'reload\n');
  return {
    ok: true,
    message: clean.enabled
      ? clean.transport === 'direct'
        ? `虚拟局域网已保存，正在直连 EasyTier ${clean.directProtocol.toUpperCase()}${virtualLanUsesP2p(clean) ? '（已允许 P2P 直连）' : ''}…`
        : '虚拟局域网已保存，正在通过 Reality 通道连接…'
      : '虚拟局域网已关闭。',
  };
}

const DOMESTIC_PROBE_URL = 'http://connect.rom.miui.com/generate_204';
const DOMESTIC_PROBE_HOST = new URL(DOMESTIC_PROBE_URL).host;

export function isDomesticProbeStatusOk(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 400;
}

export function buildDomesticProbeRequestOptions(port: number, timeoutMs = 8000): http.RequestOptions {
  return {
    host: '127.0.0.1',
    port,
    family: 4,
    method: 'GET',
    path: DOMESTIC_PROBE_URL,
    headers: {
      Host: DOMESTIC_PROBE_HOST,
    },
    agent: false,
    timeout: timeoutMs,
  };
}

export function probeDomesticHttpProxy(port: number, timeoutMs = 8000): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = http.request(buildDomesticProbeRequestOptions(port, timeoutMs), (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('timeout', () => req.destroy(new Error('连接国内代理超时（8 秒）')));
    req.on('error', reject);
    req.end();
  });
}

function getEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

export async function testDomesticUpstreamConnectivity(
  root: string,
  outbound: Record<string, unknown>,
): Promise<ActionResponse> {
  if (!outbound || typeof outbound !== 'object' || Array.isArray(outbound)) {
    return { ok: false, message: '国内代理配置必须是 JSON 对象。' };
  }
  const typeVal = String(outbound.type || '').trim();
  if (!typeVal) {
    return { ok: false, message: '请先填写国内代理配置后再测试。' };
  }
  if (typeVal.toLowerCase() === 'shadowsocks') {
    return { ok: false, message: '国内代理已不再支持 Shadowsocks，请改用 VLESS 或 Trojan。' };
  }
  if (typeVal === 'selector' || typeVal === 'urltest') {
    return { ok: false, message: '国内代理只支持单条服务器配置。' };
  }

  const singBox = resolveSingBoxBinary(root);
  if (!fs.existsSync(singBox)) {
    return { ok: false, message: '未找到核心组件，请重新安装 Kiri。' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-dom-test-'));
  const cfgPath = path.join(tmpDir, 'test.json');
  let child: ReturnType<typeof spawn> | null = null;

  try {
    const port = await getEphemeralLoopbackPort();
    const probeOutbound: Record<string, unknown> = {
      ...structuredClone(outbound),
      tag: 'domestic',
    };
    const testConfig = {
      log: { level: 'error' },
      dns: {
        servers: [{ type: 'udp', tag: 'china-dns', server: '223.5.5.5', server_port: 53, detour: 'direct' }],
        final: 'china-dns',
        strategy: 'ipv4_only',
      },
      inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: port }],
      outbounds: [probeOutbound, { type: 'direct', tag: 'direct' }],
      route: {
        final: 'domestic',
        default_domain_resolver: { server: 'china-dns' },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(testConfig, null, 2), 'utf-8');

    // 1. Schema validation via sing-box check (async so main process IPC stays responsive)
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(singBox, ['check', '-c', cfgPath], { windowsHide: true, timeout: 8000 }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch {
      return { ok: false, message: '国内代理配置校验未通过，请检查填写内容。' };
    }

    // 2. End-to-end proxy handshake probe over isolated local mixed port
    let spawnError: Error | null = null;
    child = spawn(singBox, ['run', '-c', cfgPath], {
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    });
    child.once('error', (err) => {
      spawnError = err;
    });

    let listening = false;
    for (let i = 0; i < 30; i += 1) {
      if (await probeTcpPort('127.0.0.1', port, 150)) {
        listening = true;
        break;
      }
      if (spawnError || child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!listening) {
      return { ok: false, message: '国内代理测试启动失败，请稍后重试。' };
    }

    const started = Date.now();
    const statusCode = await probeDomesticHttpProxy(port, 8000);
    const elapsedMs = Date.now() - started;

    if (isDomesticProbeStatusOk(statusCode)) {
      return {
        ok: true,
        message: `国内代理连通正常，耗时 ${elapsedMs} ms。`,
      };
    }
    return {
      ok: false,
      message: `国内代理返回异常响应（HTTP ${statusCode}），请检查服务端配置。`,
    };
  } catch (err) {
    return {
      ok: false,
      message:
        err instanceof Error && err.message.includes('超时')
          ? '国内代理连接超时，请检查服务器、端口和凭据。'
          : '国内代理连通测试失败，请检查服务器、端口和凭据。',
    };
  } finally {
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      await new Promise((r) => setTimeout(r, 150));
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure
    }
  }
}
