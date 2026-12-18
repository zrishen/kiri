import path from 'node:path';
import { readJsonSafe } from './atomic-fs';
import { killProcessTree } from './isolated-probes';
import {
  isCommandLineForKiriRole,
  isPidAlive,
  KiriChildRole,
  readProcessCommandLine,
} from './process-identity';

export interface OrphanCleanupDeps {
  isPidAlive?: (pid: number) => boolean;
  readProcessCommandLine?: (pid: number) => string | null;
  killProcessTree?: (pid: number) => void;
  log?: (message: string) => void;
}

interface OrphanCandidate {
  stateFile: string;
  field: string;
  role: KiriChildRole;
  label: string;
}

const ORPHAN_CANDIDATES: OrphanCandidate[] = [
  { stateFile: 'runtime.json', field: 'CorePid', role: 'sing-box', label: 'sing-box' },
  { stateFile: 'status.json', field: 'LanRelayPid', role: 'sing-box', label: 'virtual LAN relay' },
  { stateFile: 'gateway.json', field: 'Pid', role: 'gateway', label: 'gateway worker' },
  { stateFile: 'status.json', field: 'LanPid', role: 'easytier', label: 'EasyTier' },
];

/**
 * Stops child processes left behind by a crashed/terminated previous supervisor.
 * Every PID is verified against its command line (role + data root) before being
 * killed, so stale/PID-reused entries can never terminate an unrelated process.
 */
export function cleanupOrphanedKiriChildren(
  root: string,
  stateDir: string,
  deps: OrphanCleanupDeps = {},
): number[] {
  const alive = deps.isPidAlive ?? isPidAlive;
  const readCommandLine = deps.readProcessCommandLine ?? readProcessCommandLine;
  const kill = deps.killProcessTree ?? killProcessTree;
  const log = deps.log ?? (() => undefined);
  const cleaned: number[] = [];

  for (const candidate of ORPHAN_CANDIDATES) {
    const statePath = path.join(stateDir, candidate.stateFile);
    const data = readJsonSafe<Record<string, unknown>>(statePath, {});
    const rawPid = data[candidate.field];
    const pid = typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
    if (!pid || pid === process.pid) continue;
    if (!alive(pid)) continue;
    const commandLine = readCommandLine(pid);
    if (!isCommandLineForKiriRole(commandLine, candidate.role, root)) {
      log(
        `Skipping stale ${candidate.label} PID ${pid}: command line does not match ${root}.`,
      );
      continue;
    }
    kill(pid);
    cleaned.push(pid);
    log(`Stopped orphaned ${candidate.label} process (PID ${pid}) from previous supervisor.`);
  }
  return cleaned;
}
