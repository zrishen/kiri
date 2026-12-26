import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic, writeTextAtomic } from './atomic-fs';
import { probeTcpPort } from './network';
import { isPidAlive, readProcessCommandLine } from './process-identity';
import { resolveSingBoxBinary } from './settings';

export function getConfiguredOutboundTags(root: string): Set<string> {
  const cfg = readJsonSafe<{ outbounds?: Array<{ tag?: string }> } | null>(
    path.join(root, 'config', 'config.json'),
    null,
  );
  const tags = new Set<string>();
  for (const item of cfg?.outbounds || []) {
    if (item?.tag) tags.add(item.tag);
  }
  return tags;
}

function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {
      // Fallback below
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited
  }
}

export function isIsolatedProbeCommandLine(
  commandLine: string | null | undefined,
  configPath: string,
): boolean {
  const cmd = String(commandLine || '').replace(/\//g, '\\').toLowerCase();
  const cfg = String(configPath || '').replace(/\//g, '\\').toLowerCase();
  return Boolean(cmd && cfg && cmd.includes(cfg));
}

export function cleanStaleProbeProcesses(root: string): void {
  const workDir = path.join(root, 'work');
  if (!fs.existsSync(workDir)) return;
  for (const entry of fs.readdirSync(workDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('isolated-probes-')) continue;
    const fullDir = path.join(workDir, entry.name);
    const pidFile = path.join(fullDir, 'pid.txt');
    const cfgPath = path.join(fullDir, 'probe-config.json');
    try {
      if (fs.existsSync(pidFile)) {
        const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
        if (pid > 0 && isPidAlive(pid)) {
          // Never trust a stale pid.txt alone: PID could have been reused by an unrelated process.
          const commandLine = readProcessCommandLine(pid);
          if (isIsolatedProbeCommandLine(commandLine, cfgPath)) {
            killProcessTree(pid);
          }
        }
      }
    } catch {
      // Ignore
    }
    try {
      fs.rmSync(fullDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  }
}

export interface ProbePoolHandle {
  ports: Record<string, number>;
  close(): void;
}

let activeProbeMutex: Promise<void> = Promise.resolve();

function createProbeAbortError(): Error {
  const err = new Error('Isolated probe aborted');
  err.name = 'AbortError';
  return err;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function openIsolatedProbePool(
  root: string,
  candidateTags: string[],
  signal?: AbortSignal,
): Promise<ProbePoolHandle> {
  if (signal?.aborted) {
    throw createProbeAbortError();
  }

  let releaseLock!: () => void;
  const prevLock = activeProbeMutex;
  activeProbeMutex = new Promise<void>((res) => {
    releaseLock = res;
  });
  await prevLock;

  let proc: ChildProcess | null = null;
  const tempDir = path.join(root, 'work', `isolated-probes-${crypto.randomBytes(6).toString('hex')}`);

  try {
    if (signal?.aborted) {
      throw createProbeAbortError();
    }

    const mainCfg = readJsonSafe<{ outbounds?: Array<Record<string, unknown>> } | null>(
      path.join(root, 'config', 'config.json'),
      null,
    );
    if (!mainCfg?.outbounds?.length) {
      throw new Error('config/config.json not available for isolated probes');
    }

    const byTag = new Map<string, Record<string, unknown>>();
    for (const ob of mainCfg.outbounds) {
      if (typeof ob.tag === 'string') {
        byTag.set(ob.tag, ob);
      }
    }

    const needed = new Set<string>(['direct']);
    const queue = [...candidateTags.filter((t) => byTag.has(t))];
    for (const t of queue) needed.add(t);

    while (queue.length > 0) {
      const current = queue.shift()!;
      const ob = byTag.get(current);
      if (!ob) continue;
      if (Array.isArray(ob.outbounds)) {
        for (const child of ob.outbounds) {
          if (typeof child === 'string' && !needed.has(child) && byTag.has(child)) {
            needed.add(child);
            queue.push(child);
          }
        }
      }
      if (typeof ob.detour === 'string' && !needed.has(ob.detour) && byTag.has(ob.detour)) {
        needed.add(ob.detour);
        queue.push(ob.detour);
      }
    }

    const ports: Record<string, number> = {};
    const inbounds: Array<Record<string, unknown>> = [];
    const routeRules: Array<Record<string, unknown>> = [];

    for (const tag of candidateTags) {
      if (!byTag.has(tag)) continue;
      const port = await reserveEphemeralPort();
      ports[tag] = port;
      const inboundTag = `probe-${tag}`;
      inbounds.push({
        type: 'mixed',
        tag: inboundTag,
        listen: '127.0.0.1',
        listen_port: port,
      });
      routeRules.push({
        inbound: [inboundTag],
        action: 'route',
        outbound: tag,
      });
    }

    if (inbounds.length === 0) {
      throw new Error('No valid candidate outbounds found in config.json');
    }

    const outbounds = mainCfg.outbounds
      .filter((ob) => typeof ob.tag === 'string' && needed.has(ob.tag))
      .map((ob) => {
        const clone = structuredClone(ob);
        if (clone.domain_resolver) {
          clone.domain_resolver = { server: 'china-dns' };
        }
        return clone;
      });

    const probeConfig = {
      log: { disabled: true },
      dns: {
        servers: [{ type: 'udp', tag: 'china-dns', server: '223.5.5.5', server_port: 53, detour: 'direct' }],
        final: 'china-dns',
        strategy: 'ipv4_only',
      },
      inbounds,
      outbounds,
      route: {
        auto_detect_interface: true,
        rules: routeRules,
        final: 'direct',
        default_domain_resolver: { server: 'china-dns' },
      },
    };

    if (signal?.aborted) {
      throw createProbeAbortError();
    }

    fs.mkdirSync(tempDir, { recursive: true });
    const cfgPath = path.join(tempDir, 'probe-config.json');
    writeJsonAtomic(cfgPath, probeConfig);

    const singBox = resolveSingBoxBinary(root);
    let spawnError: Error | null = null;
    proc = spawn(singBox, ['run', '-D', root, '-c', cfgPath], {
      cwd: root,
      stdio: 'ignore',
      windowsHide: true,
    });
    proc.once('error', (err) => {
      spawnError = err;
    });
    if (proc.pid) {
      writeTextAtomic(path.join(tempDir, 'pid.txt'), String(proc.pid));
    }

    const deadline = Date.now() + 8000;
    const portList = Object.values(ports);
    let allReady = false;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw createProbeAbortError();
      }
      if (spawnError) {
        throw spawnError;
      }
      if (proc.exitCode !== null) {
        throw new Error(`Isolated probe sing-box exited early (${proc.exitCode})`);
      }
      const checks = await Promise.all(portList.map((p) => probeTcpPort('127.0.0.1', p, 400)));
      if (signal?.aborted) {
        throw createProbeAbortError();
      }
      if (checks.every(Boolean)) {
        allReady = true;
        break;
      }
      await waitAbortable(150, signal);
    }

    if (!allReady) {
      throw new Error('Timed out waiting for isolated probe ports');
    }

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', close);
      if (proc?.pid) {
        killProcessTree(proc.pid);
      }
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
      releaseLock();
    };

    if (signal) {
      if (signal.aborted) {
        close();
        throw createProbeAbortError();
      }
      signal.addEventListener('abort', close, { once: true });
    }

    return { ports, close };
  } catch (err) {
    if (proc?.pid) {
      killProcessTree(proc.pid);
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
    releaseLock();
    throw err;
  }
}
