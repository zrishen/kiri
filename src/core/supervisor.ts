import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendRotatingLog,
  readJsonSafe,
  stableStringify,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-fs';
import { generateSingBoxConfig } from './config-generator';
import { HealthRecordForRefresh, reloadDecision } from './core-refresh';
import {
  buildEasyTierPeerUri,
  getEasyTierSpawnArgs,
  normalizeVirtualLanSettings,
  planVirtualLanRuntime,
  queryEasyTierPeers,
  redactEasyTierLogLine,
  resolveEasyTierCoreBinary,
  validateVirtualLanSettings,
  virtualLanNeedsDomestic,
  virtualLanUsesP2p,
  writeEasyTierConfig,
} from './easytier';
import { cleanStaleProbeProcesses, killProcessTree } from './isolated-probes';
import { buildLanRelayConfig, hashLanRelayConfig, writeLanRelayConfig } from './lan-relay';
import {
  detectConflictingTunsAsync,
  flushSystemDnsCacheAsync,
  isPhysicalAdapterUpAsync,
  isProcessElevated,
  probeTcpPort,
  removeStaleWintunDevice,
} from './network';
import { cleanupOrphanedKiriChildren } from './orphan-cleanup';
import { ensureRootInitialized, loadSettings, resolveDataRoot, resolveSingBoxBinary, updateLocalSettings } from './settings';
import { restoreManualNodeSelection } from './selection-restore';
import { updateSubscription } from './subscription';
import { bootstrapRuntimeOutboundsFromCache } from './runtime-outbounds';
import { disableWindowsSystemProxy } from './system-proxy';
import { isSupervisorLockActive, SupervisorLockRecord } from './supervisor-lock';

function sha256File(filePath: string): string {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function waitForExit(proc: ChildProcess | null, timeoutMs: number): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.pid === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function acquireSupervisorLock(
  root: string,
  lockPath: string,
  record: SupervisorLockRecord,
  log: (msg: string) => void,
): Promise<boolean> {
  const content = JSON.stringify(record, null, 2) + '\n';
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, content, 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let existing: SupervisorLockRecord | null = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as SupervisorLockRecord;
      } catch {
        existing = null;
      }
      if (existing && isSupervisorLockActive(root, existing, { selfPid: process.pid })) {
        log(`Supervisor already active (PID ${existing.pid}); exiting duplicate instance.`);
        return false;
      }
      if (!existing || !existing.pid) {
        // Another instance may be in the middle of creating/writing the lock.
        let recent = false;
        try {
          recent = Date.now() - fs.statSync(lockPath).mtimeMs < 2000;
        } catch {
          continue;
        }
        if (recent) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
      }
      log(`Ignoring stale supervisor lock (PID ${String(existing?.pid ?? 'unknown')}).`);
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another contender may have removed/replaced it; retry exclusive create.
      }
    }
  }
  log('Supervisor lock contention: another instance is starting.');
  return false;
}

export async function runSupervisor(root: string): Promise<void> {
  ensureRootInitialized(root);
  const initialSettings = loadSettings(root, true);
  const initialTunEnabled = initialSettings.TunEnabled !== false;
  const initialLanEnabled = Boolean(initialSettings.VirtualLan?.enabled);
  if ((initialTunEnabled || initialLanEnabled) && !isProcessElevated()) {
    throw new Error('Kiri supervisor requires administrator privileges when TUN or Virtual LAN is enabled.');
  }

  const stateDir = path.join(root, 'state');
  const logPath = path.join(root, 'logs', 'service.log');
  const lockPath = path.join(stateDir, 'supervisor.lock');
  const stopPath = path.join(stateDir, 'service.stop');
  const gatewayRestartPath = path.join(stateDir, 'gateway-restart.request');
  const coreReloadPath = path.join(stateDir, 'core-reload.request');
  const lanReloadPath = path.join(stateDir, 'lan-reload.request');
  const runtimePath = path.join(stateDir, 'runtime.json');
  const statusPath = path.join(stateDir, 'status.json');
  const gatewayStatePath = path.join(stateDir, 'gateway.json');
  const lanRelayStderrLogPath = path.join(root, 'logs', 'lan-relay-stderr.log');

  const log = (msg: string) => appendRotatingLog(logPath, msg);
  let lastStatusPayload: Record<string, unknown> | null = null;
  let lastStatusFingerprint = '';
  let lastStatusWriteAt = 0;
  const writeStatus = (payload: Record<string, unknown>, force = false) => {
    lastStatusPayload = payload;
    const { UpdatedAt: _ignored, ...rest } = payload;
    const fingerprint = stableStringify(rest);
    const now = Date.now();
    if (force || fingerprint !== lastStatusFingerprint || now - lastStatusWriteAt >= 5000) {
      writeJsonAtomic(statusPath, payload);
      lastStatusFingerprint = fingerprint;
      lastStatusWriteAt = now;
    }
  };

  const baseSettingsPath = path.join(root, 'config', 'settings.json');
  const localSettingsPath = path.join(root, 'config', 'settings.local.json');
  const statStamp = (filePath: string): string => {
    try {
      const st = fs.statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'missing';
    }
  };
  let cachedSettings = initialSettings;
  let cachedSettingsStamp = `${statStamp(baseSettingsPath)}|${statStamp(localSettingsPath)}`;
  const loadSettingsCached = (forceReload = false) => {
    const stamp = `${statStamp(baseSettingsPath)}|${statStamp(localSettingsPath)}`;
    if (forceReload || stamp !== cachedSettingsStamp || !cachedSettings.PhysicalInterface) {
      cachedSettings = loadSettings(root, true);
      cachedSettingsStamp = stamp;
    }
    return cachedSettings;
  };

  // Single supervisor instance guard. A lock left by a previous boot/crash may
  // hold a PID that Windows later reuses for an unrelated process; ignore it
  // unless both the boot timestamp and process identity match a live supervisor.
  const supervisorStartId = crypto.randomUUID();
  const lockAcquired = await acquireSupervisorLock(
    root,
    lockPath,
    {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      instanceId: supervisorStartId,
    },
    log,
  );
  if (!lockAcquired) {
    return;
  }
  const orphaned = cleanupOrphanedKiriChildren(root, stateDir, { log });
  if (orphaned.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  writeStatus(
    {
      Phase: 'starting',
      ServiceVersion: 4,
      SupervisorPid: process.pid,
      SupervisorStartId: supervisorStartId,
      CorePid: null,
      GatewayPid: null,
      LanPid: null,
      LanRelayPid: null,
      LanError: null,
      PublicPort: initialSettings.PublicPort,
      UpdatedAt: new Date().toISOString(),
    },
    true,
  );
  const heartbeatTimer = setInterval(() => {
    if (!lastStatusPayload) return;
    if (Date.now() - lastStatusWriteAt < 4500) return;
    writeStatus(
      {
        ...lastStatusPayload,
        UpdatedAt: new Date().toISOString(),
      },
      true,
    );
  }, 5000);
  heartbeatTimer.unref?.();

  for (const stale of [stopPath, gatewayRestartPath, coreReloadPath, lanReloadPath]) {
    try {
      if (fs.existsSync(stale)) fs.unlinkSync(stale);
    } catch {
      // Ignore
    }
  }
  cleanStaleProbeProcesses(root);

  let coreProc: ChildProcess | null = null;
  let gatewayProc: ChildProcess | null = null;
  let lanProc: ChildProcess | null = null;
  let lanRelayProc: ChildProcess | null = null;
  let coreRetryAt = 0;
  let gatewayRetryAt = 0;
  let lanRetryAt = 0;
  let lanRelayRetryAt = 0;
  let lanRelayHash = '';
  let relaySettingsKey = '';
  let relayDesiredHash = '';
  let relayConfigError = '';
  let lastRelayConfigError = '';
  let lanPinAttempts = 0;
  let lanPinNextAt = 0;
  let lanPinned = false;
  let lastLanError: string | null = null;
  let lastGatewayPid = 0;
  let pendingCoreRefresh = false;
  let coreRefreshCheckAt = 0;
  let restoreSelectionAt = 0;
  let restoreSelectionDone = true;
  let restoreSelectionAttempts = 0;
  let failed = false;
  let stopRequested = false;

  const updateGatewayState = () => {
    const pid = gatewayProc?.pid ?? null;
    if ((pid ?? 0) === lastGatewayPid) return;
    lastGatewayPid = pid ?? 0;
    writeJsonAtomic(gatewayStatePath, {
      Pid: pid,
      StartTicks: pid ? String(Date.now()) : null,
      SupervisorPid: process.pid,
      ServiceVersion: 4,
      ReloadSupported: false,
    });
  };

  const stopChild = (proc: ChildProcess | null): null => {
    if (proc && proc.exitCode === null && proc.pid) {
      killProcessTree(proc.pid);
    }
    return null;
  };

  const guardChild = (proc: ChildProcess, label: string): ChildProcess => {
    proc.once('error', (err) => {
      log(`${label} process error: ${err instanceof Error ? err.message : String(err)}`);
    });
    return proc;
  };

  const childDead = (proc: ChildProcess | null): boolean =>
    Boolean(proc && (proc.exitCode !== null || proc.pid === undefined));

  const onSignal = () => {
    stopRequested = true;
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const endpointRefreshMs = Math.max(60_000, Number(initialSettings.SakuraEndpointRefreshMinutes ?? 60) * 60_000);
  let nextEndpointRefreshAt = Date.now() + endpointRefreshMs;

  log(
    initialTunEnabled
      ? 'Kiri supervisor started (TUN mode). Gateway TUN owns routing; DirectDomains/ForeignDomains split with DomesticUpstream fallback.'
      : 'Kiri supervisor started (Proxy-only mode, no TUN). Listening on local HTTP/SOCKS gateway port.',
  );

  try {
    while (!stopRequested && !fs.existsSync(stopPath)) {
      // Consume reload requests before reading settings: callers persist the new
      // configuration first and only then touch the request file, so loading
      // afterwards guarantees this iteration sees the updated TunEnabled state.
      let coreReloadRequested = false;
      if (fs.existsSync(coreReloadPath)) {
        try {
          fs.unlinkSync(coreReloadPath);
          coreReloadRequested = true;
        } catch {
          // Leave the request for the next tick if it cannot be removed yet.
        }
      }
      let lanReloadRequested = false;
      if (fs.existsSync(lanReloadPath)) {
        try {
          fs.unlinkSync(lanReloadPath);
          lanReloadRequested = true;
        } catch {
          // Leave the request for the next tick if it cannot be removed yet.
        }
      }

      const settings = loadSettingsCached(coreReloadRequested || lanReloadRequested);
      const tunEnabled = settings.TunEnabled !== false;
      const lanCfg = normalizeVirtualLanSettings(settings.VirtualLan);
      const hasDomestic = Boolean(settings.DomesticUpstream && String(settings.DomesticUpstream.type || '').trim());
      const otherTuns = tunEnabled ? await detectConflictingTunsAsync(settings.TunName) : [];
      const physicalUp = tunEnabled
        ? Boolean(settings.PhysicalInterface) && (await isPhysicalAdapterUpAsync(settings.PhysicalInterface))
        : true;
      const wantCore = tunEnabled ? physicalUp && otherTuns.length === 0 && isProcessElevated() : true;
      const lanPlan = planVirtualLanRuntime(lanCfg, {
        hasDomestic,
        elevated: isProcessElevated(),
      });
      const lanDirect = lanPlan.direct;
      const wantLan = lanPlan.wantLan;
      const wantLanRuntime = lanPlan.wantEasyTier;
      const wantLanRelay = lanPlan.wantLanRelay;
      const lanNeedsDomestic = virtualLanNeedsDomestic(lanCfg);

      // Reload core on request (rules changed) without restarting supervisor/gateway.
      // The virtual LAN relay runs in its own process, so core restarts never cut EasyTier.
      if (coreReloadRequested && coreProc) {
        log(`Reloading sing-box core (PID ${coreProc.pid}) on request.`);
        const proc = coreProc;
        coreProc = stopChild(coreProc);
        await waitForExit(proc, 4000);
        coreRetryAt = 0;
      }

      // Reload EasyTier on explicit request
      if (lanReloadRequested && lanProc) {
        log(`Reloading EasyTier (PID ${lanProc.pid}) on request.`);
        const lp = lanProc;
        lanProc = stopChild(lanProc);
        await waitForExit(lp, 3000);
        lanRetryAt = 0;
      }

      // Check core status
      if (coreProc && childDead(coreProc)) {
        log(`sing-box exited (code ${coreProc.exitCode ?? 'spawn error'}); retrying in 3s.`);
        coreProc = null;
        coreRetryAt = Date.now() + 3000;
      } else if (coreProc && !wantCore) {
        log(
          otherTuns.length > 0
            ? `Stopping sing-box because another TUN is active: ${otherTuns.join(', ')}`
            : `Stopping sing-box because physical interface is unavailable: ${settings.PhysicalInterface}`,
        );
        coreProc = stopChild(coreProc);
      }

      // Start core if needed
      if (wantCore && !coreProc && Date.now() >= coreRetryAt) {
        try {
          if (await probeTcpPort('127.0.0.1', settings.ControllerPort, 500)) {
            throw new Error(`Controller port ${settings.ControllerPort} is already occupied.`);
          }
          const outboundsPath = path.join(stateDir, 'sakura-outbounds.json');
          if (!fs.existsSync(outboundsPath)) {
            await updateSubscription(root, { maxAgeHours: 12 });
          }
          const bootstrapped = bootstrapRuntimeOutboundsFromCache(root);
          if (bootstrapped) {
            log(
              `Bootstrapped runtime entries from cached subscription: ${bootstrapped.total} total, ${bootstrapped.added} added.`,
            );
          }
          const generated = await generateSingBoxConfig(root, {
            proxyOnly: !tunEnabled,
            outputName: 'config.json',
          });
          const singBox = resolveSingBoxBinary(root);
          if (tunEnabled) {
            const staleTun = removeStaleWintunDevice(settings.TunName);
            if (staleTun.state === 'removed') {
              log(`Removed stale WinTun device for interface ${settings.TunName} before starting core.`);
            } else if (staleTun.state === 'failed') {
              log(`Could not remove stale WinTun device for ${settings.TunName}: ${staleTun.message ?? 'unknown error'}`);
            }
          }
          coreProc = guardChild(
            spawn(singBox, ['run', '-D', root, '-c', generated.configPath], {
              cwd: root,
              stdio: ['ignore', 'ignore', 'pipe'],
              windowsHide: true,
            }),
            'sing-box',
          );
          coreProc.stderr?.on('data', (chunk: Buffer) => {
            const stderrLogPath = path.join(root, 'logs', 'sing-box-stderr.log');
            for (const line of String(chunk).split(/\r?\n/)) {
              if (line.trim()) {
                appendRotatingLog(stderrLogPath, line);
              }
            }
          });
          writeJsonAtomic(runtimePath, {
            CorePid: coreProc.pid,
            CoreStartTicks: String(Date.now()),
            SupervisorPid: process.pid,
            TunEnabled: tunEnabled,
            Elevated: isProcessElevated(),
            ServiceVersion: 4,
            StartedAt: new Date().toISOString(),
          });
          if (tunEnabled) {
            void flushSystemDnsCacheAsync();
          }
          pendingCoreRefresh = false;
          restoreSelectionAt = Date.now() + 1000;
          restoreSelectionDone = false;
          restoreSelectionAttempts = 0;
          log(`sing-box started (PID ${coreProc.pid}).`);
        } catch (err) {
          log(`sing-box start postponed: ${err instanceof Error ? err.message : String(err)}`);
          coreProc = stopChild(coreProc);
          coreRetryAt = Date.now() + 10_000;
        }
      }

      // Re-apply the persisted manual node selection after a core (re)start.
      // Selector state lives in the core process, so a reload resets it to the
      // config defaults; restore it instead of waiting for the next tick.
      if (
        !restoreSelectionDone &&
        coreProc &&
        !childDead(coreProc) &&
        Date.now() >= restoreSelectionAt
      ) {
        const result = await restoreManualNodeSelection(root, settings.ControllerPort, 2500);
        if (result.restored) {
          log(`Restored manual node selection: ${result.group} -> ${result.tag}`);
          restoreSelectionDone = true;
        } else if (
          ['not-manual', 'no-selection', 'missing-group', 'no-secret'].includes(result.reason || '')
        ) {
          restoreSelectionDone = true;
        } else {
          restoreSelectionAttempts += 1;
          if (restoreSelectionAttempts >= 4) {
            log(
              `Manual node selection restore skipped after ${restoreSelectionAttempts} attempts (${result.reason || 'unknown'}).`,
            );
            restoreSelectionDone = true;
          } else {
            restoreSelectionAt = Date.now() + 1500;
          }
        }
      }

      // Manage the dedicated virtual LAN relay in its own sing-box process.
      // Keeping it separate from the main core means Sakura endpoint refreshes
      // and health-triggered core reloads can never cut the EasyTier tunnel.
      if (wantLanRelay) {
        const relayKey = stableStringify({
          root,
          domestic: lanNeedsDomestic ? settings.DomesticUpstream || {} : {},
          virtualLan: lanCfg,
          physicalInterface: settings.PhysicalInterface || '',
        });
        if (relayKey !== relaySettingsKey) {
          relaySettingsKey = relayKey;
          relayDesiredHash = '';
          relayConfigError = '';
          try {
            relayDesiredHash = hashLanRelayConfig(buildLanRelayConfig(root, settings));
          } catch (err) {
            relayConfigError = err instanceof Error ? err.message : String(err);
            if (relayConfigError !== lastRelayConfigError) {
              log(`Virtual LAN relay config error: ${relayConfigError}`);
              lastRelayConfigError = relayConfigError;
              lastLanError = `虚拟局域网中转配置错误：${relayConfigError}`;
            }
          }
        }
      } else {
        relaySettingsKey = '';
        relayDesiredHash = '';
        relayConfigError = '';
        lastRelayConfigError = '';
      }

      if (lanRelayProc && childDead(lanRelayProc)) {
        log(`Virtual LAN relay exited (code ${lanRelayProc.exitCode ?? 'spawn error'}); retrying in 2s.`);
        lanRelayProc = null;
        lanRelayHash = '';
        lanRelayRetryAt = Date.now() + 2000;
      }
      if (lanRelayProc && (!wantLanRelay || (relayDesiredHash && relayDesiredHash !== lanRelayHash))) {
        log(
          !wantLanRelay
            ? `Stopping virtual LAN relay (PID ${lanRelayProc.pid}).`
            : `Reloading virtual LAN relay (PID ${lanRelayProc.pid}) because relay settings changed.`,
        );
        const rp = lanRelayProc;
        lanRelayProc = stopChild(lanRelayProc);
        await waitForExit(rp, 3000);
        lanRelayHash = '';
        lanRelayRetryAt = 0;
      }

      if (
        wantLanRelay &&
        !lanRelayProc &&
        Date.now() >= lanRelayRetryAt
      ) {
        if (relayConfigError) {
          lanRelayRetryAt = Date.now() + 5000;
        } else {
          try {
            if (await probeTcpPort('127.0.0.1', lanCfg.relayPort, 300)) {
              throw new Error(`端口 ${lanCfg.relayPort} 已被占用`);
            }
            const relay = writeLanRelayConfig(root, settings);
            const singBox = resolveSingBoxBinary(root);
            const proc = guardChild(
              spawn(singBox, ['run', '-D', root, '-c', relay.configPath], {
                cwd: root,
                stdio: ['ignore', 'ignore', 'pipe'],
                windowsHide: true,
              }),
              'Virtual LAN relay',
            );
            proc.stderr?.on('data', (chunk: Buffer) => {
              for (const line of String(chunk).split(/\r?\n/)) {
                if (line.trim()) appendRotatingLog(lanRelayStderrLogPath, line);
              }
            });
            lanRelayProc = proc;
            lanRelayHash = relay.hash;
            lanRelayRetryAt = 0;
            log(`Virtual LAN relay started (PID ${proc.pid}) on 127.0.0.1:${lanCfg.relayPort}.`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            lastLanError = `虚拟局域网中转启动失败：${msg}`;
            log(`Virtual LAN relay start postponed: ${msg}`);
            lanRelayProc = stopChild(lanRelayProc);
            lanRelayHash = '';
            lanRelayRetryAt = Date.now() + 5000;
          }
        }
      }

      // Manage embedded EasyTier virtual LAN process (stealth relay via dedicated relay process)
      if (lanProc && childDead(lanProc)) {
        log(`EasyTier exited (code ${lanProc.exitCode ?? 'spawn error'}); retrying in 4s.`);
        lastLanError = `EasyTier 异常退出（exit ${lanProc.exitCode ?? 'spawn error'}）`;
        lanProc = null;
        lanRetryAt = Date.now() + 4000;
      } else if (lanProc && !wantLanRuntime) {
        log(`Stopping EasyTier (PID ${lanProc.pid}).`);
        const lp = lanProc;
        lanProc = stopChild(lanProc);
        await waitForExit(lp, 3000);
        lastLanError = null;
      }

      if (!lanCfg.enabled) {
        lastLanError = null;
      } else if (lanNeedsDomestic && !hasDomestic) {
        lastLanError = '虚拟局域网依赖国内代理（Reality）通道，请先配置国内代理。';
      } else if (!lanCfg.networkSecret) {
        lastLanError = '请先填写虚拟局域网密钥。';
      } else if (!isProcessElevated()) {
        lastLanError = '虚拟局域网需要管理员权限创建虚拟网卡。';
      }

      if (wantLanRuntime && !lanProc && Date.now() >= lanRetryAt) {
        try {
          let readyToStart = true;
          if (!lanDirect) {
            if (!lanRelayProc || childDead(lanRelayProc)) {
              readyToStart = false;
            } else if (!(await probeTcpPort('127.0.0.1', lanCfg.relayPort, 400))) {
              readyToStart = false;
            }
          }
          if (!readyToStart) {
            lanRetryAt = Date.now() + 1000;
          } else {
            const etCore = resolveEasyTierCoreBinary(root);
            if (!fs.existsSync(etCore)) {
              throw new Error(`未找到 easytier-core.exe：${etCore}`);
            }
            const etConfigPath = writeEasyTierConfig(root, lanCfg);
            const effectiveP2p = virtualLanUsesP2p(lanCfg);
            const etArgs = getEasyTierSpawnArgs(etConfigPath, lanCfg.rpcPort, effectiveP2p);
            const staleLan = removeStaleWintunDevice(lanCfg.devName);
            if (staleLan.state === 'removed') {
              log(`Removed stale WinTun device for EasyTier interface ${lanCfg.devName}.`);
            }
            lanProc = guardChild(
              spawn(etCore, etArgs, {
                cwd: path.dirname(etCore),
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
              }),
              'EasyTier',
            );
            const etLogPath = path.join(root, 'logs', 'easytier.log');
            const pipeEtLog = (chunk: Buffer) => {
              for (const line of String(chunk).split(/\r?\n/)) {
                if (line.trim()) appendRotatingLog(etLogPath, redactEasyTierLogLine(line));
              }
            };
            lanProc.stdout?.on('data', pipeEtLog);
            lanProc.stderr?.on('data', pipeEtLog);
            lastLanError = null;
            lanPinAttempts = 0;
            lanPinNextAt = Date.now() + 2500;
            lanPinned = false;
            log(
              lanDirect
                ? `EasyTier started (PID ${lanProc.pid}) via direct ${buildEasyTierPeerUri(lanCfg)}${effectiveP2p ? ' (P2P enabled)' : ''}.`
                : `EasyTier started (PID ${lanProc.pid}) via Reality relay 127.0.0.1:${lanCfg.relayPort}.`,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastLanError = msg;
          log(`EasyTier start postponed: ${msg}`);
          lanProc = stopChild(lanProc);
          lanRetryAt = Date.now() + 8000;
        }
      }

      // Pin the first DHCP-assigned virtual LAN address into local settings so
      // subsequent EasyTier restarts keep the same fixed IP instead of re-leasing.
      if (
        wantLan &&
        lanProc &&
        !childDead(lanProc) &&
        !lanCfg.ipv4 &&
        !lanPinned &&
        lanPinAttempts < 60 &&
        Date.now() >= lanPinNextAt
      ) {
        lanPinAttempts += 1;
        lanPinNextAt = Date.now() + 3000;
        const queried = await queryEasyTierPeers(root, lanCfg.rpcPort, 1500);
        if (queried.ok && queried.ipv4) {
          try {
            const pinnedLan = validateVirtualLanSettings({ ...lanCfg, ipv4: queried.ipv4 });
            updateLocalSettings(root, { VirtualLan: pinnedLan });
            writeEasyTierConfig(root, pinnedLan);
            lanPinned = true;
            log(`Pinned Virtual LAN IP ${pinnedLan.ipv4} (saved to settings.local.json).`);
          } catch (err) {
            log(`Failed to pin Virtual LAN IP: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // Check gateway restart request
      if (fs.existsSync(gatewayRestartPath)) {
        try {
          fs.unlinkSync(gatewayRestartPath);
        } catch {
          // Ignore
        }
        if (gatewayProc) {
          log(`Restarting gateway worker (PID ${gatewayProc.pid}) on request.`);
          gatewayProc = stopChild(gatewayProc);
          updateGatewayState();
          gatewayRetryAt = 0;
        }
      }

      // Check gateway status
      if (gatewayProc && childDead(gatewayProc)) {
        log(`Gateway worker exited (code ${gatewayProc.exitCode ?? 'spawn error'}); retrying in 500ms.`);
        gatewayProc = null;
        updateGatewayState();
        gatewayRetryAt = Date.now() + 500;
      }

      // Start gateway worker via ELECTRON_RUN_AS_NODE=1
      if (!gatewayProc && Date.now() >= gatewayRetryAt) {
        try {
          if (await probeTcpPort('127.0.0.1', settings.PublicPort, 400)) {
            throw new Error(`Public port ${settings.PublicPort} is already occupied.`);
          }
          const workerEntry = path.join(__dirname, 'gateway-worker.js');
          gatewayProc = guardChild(
            spawn(
              process.execPath,
              [workerEntry, '--root', root, '--port', String(settings.PublicPort), '--mixed-port', String(settings.MixedPort)],
              {
                cwd: root,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                stdio: 'ignore',
                windowsHide: true,
              },
            ),
            'Gateway worker',
          );
          updateGatewayState();
          log(`Gateway worker started (PID ${gatewayProc.pid}) on 127.0.0.1:${settings.PublicPort}.`);
        } catch (err) {
          log(`Gateway worker start postponed: ${err instanceof Error ? err.message : String(err)}`);
          gatewayProc = stopChild(gatewayProc);
          updateGatewayState();
          gatewayRetryAt = Date.now() + 1000;
        }
      }

      // Periodic non-disruptive endpoint/subscription refresh
      if (coreProc && Date.now() >= nextEndpointRefreshAt) {
        nextEndpointRefreshAt = Date.now() + endpointRefreshMs;
        try {
          const cfgPath = path.join(root, 'config', 'config.json');
          const beforeHash = sha256File(cfgPath);
          await updateSubscription(root, { force: true });
          const gen = await generateSingBoxConfig(root, {
            proxyOnly: !tunEnabled,
            outputName: 'config.json',
          });
          if (beforeHash && gen.configHash !== beforeHash) {
            pendingCoreRefresh = true;
            coreRefreshCheckAt = Date.now();
            log('Staged updated sing-box config; deferring core reload until safe.');
          }
        } catch (err) {
          log(`Periodic endpoint refresh skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Evaluate safe reload decision every 30s when staged config pending
      if (pendingCoreRefresh && coreProc && Date.now() >= coreRefreshCheckAt) {
        coreRefreshCheckAt = Date.now() + 30_000;
        const health = readJsonSafe<HealthRecordForRefresh | null>(
          path.join(stateDir, 'sakura-health.json'),
          null,
        );
        const decision = reloadDecision(health);
        if (decision.reload) {
          log(`Applying staged config reload (reason: ${decision.reason}).`);
          coreProc = stopChild(coreProc);
          coreRetryAt = 0;
          pendingCoreRefresh = false;
        }
      }

      const phase =
        coreProc && gatewayProc
          ? 'running'
          : otherTuns.length > 0
            ? 'blocked'
            : 'recovering';

      writeStatus({
        Phase: phase,
        ServiceVersion: 4,
        SupervisorPid: process.pid,
        SupervisorStartId: supervisorStartId,
        CorePid: coreProc?.pid ?? null,
        GatewayPid: gatewayProc?.pid ?? null,
        LanPid: lanProc?.pid ?? null,
        LanRelayPid: lanRelayProc?.pid ?? null,
        LanError: lastLanError,
        PublicPort: settings.PublicPort,
        UpdatedAt: new Date().toISOString(),
      });

      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (err) {
    failed = true;
    log(`Supervisor fatal error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearInterval(heartbeatTimer);
    lanProc = stopChild(lanProc);
    lanRelayProc = stopChild(lanRelayProc);
    gatewayProc = stopChild(gatewayProc);
    coreProc = stopChild(coreProc);
    updateGatewayState();
    try {
      await disableWindowsSystemProxy(initialSettings.PublicPort, true);
    } catch {
      // Non-fatal cleanup
    }
    if (initialTunEnabled) {
      await flushSystemDnsCacheAsync();
    }

    for (const f of [runtimePath, stopPath]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // Ignore
      }
    }
    try {
      if (fs.existsSync(lockPath)) {
        const currentLock = readJsonSafe<SupervisorLockRecord>(lockPath, {});
        if (
          currentLock.pid === process.pid &&
          (!currentLock.instanceId || currentLock.instanceId === supervisorStartId)
        ) {
          fs.unlinkSync(lockPath);
        }
      }
    } catch {
      // Ignore
    }

    writeJsonAtomic(statusPath, {
      Phase: 'stopped',
      ServiceVersion: 4,
      UpdatedAt: new Date().toISOString(),
      Failed: failed,
    });
    writeTextAtomic(path.join(stateDir, 'last-stop.txt'), new Date().toISOString());
    log('Kiri supervisor stopped cleanly.');
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const idx = argv.indexOf('--root');
  const root = resolveDataRoot(idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null);
  runSupervisor(root).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
