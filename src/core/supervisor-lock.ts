import os from 'node:os';
import path from 'node:path';
import { readJsonSafe } from './atomic-fs';
import {
  isKiriSupervisorCommandLine,
  isPidAlive,
  readProcessCommandLine,
} from './process-identity';

export interface SupervisorLockRecord {
  pid?: number;
  startedAt?: string;
  instanceId?: string;
}

export interface SupervisorStatusRecord {
  SupervisorPid?: unknown;
  SupervisorStartId?: unknown;
  UpdatedAt?: unknown;
}

export interface SupervisorLockCheckDeps {
  selfPid?: number;
  now?: () => number;
  bootTimeMs?: () => number;
  isPidAlive?: (pid: number) => boolean;
  getProcessCommandLine?: (pid: number) => string | null;
  readStatus?: () => SupervisorStatusRecord | null;
  bootToleranceMs?: number;
  heartbeatWindowMs?: number;
}

export const DEFAULT_BOOT_TOLERANCE_MS = 30_000;
export const DEFAULT_HEARTBEAT_WINDOW_MS = 15_000;

export function defaultBootTimeMs(now = Date.now()): number {
  return now - os.uptime() * 1000;
}

export function isTimestampBeforeBoot(
  timestamp: string | null | undefined,
  now = Date.now(),
  bootTimeMs = defaultBootTimeMs(now),
  toleranceMs = DEFAULT_BOOT_TOLERANCE_MS,
): boolean {
  if (!timestamp) return false;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return false;
  return ms < bootTimeMs - toleranceMs;
}

/**
 * 判断 supervisor.lock 是否确实被当前存活的 Kiri supervisor 持有。
 * 关机/崩溃残留的锁即使 PID 被系统复用，也会因开机时间或进程身份不符被视为过期。
 */
export function isSupervisorLockActive(
  root: string,
  lock: SupervisorLockRecord,
  deps: SupervisorLockCheckDeps = {},
): boolean {
  const pid =
    typeof lock?.pid === 'number' && Number.isInteger(lock.pid) && lock.pid > 0 ? lock.pid : null;
  if (!pid) return false;
  const selfPid = deps.selfPid ?? process.pid;
  if (pid === selfPid) return false;

  const alive = deps.isPidAlive ?? isPidAlive;
  if (!alive(pid)) return false;

  const now = deps.now ?? Date.now;
  const nowMs = now();
  const bootTimeMs = (deps.bootTimeMs ?? (() => defaultBootTimeMs(nowMs)))();
  const bootToleranceMs = deps.bootToleranceMs ?? DEFAULT_BOOT_TOLERANCE_MS;

  // 上次开机留下的锁直接视为过期，不依赖 PID 是否被复用。
  if (isTimestampBeforeBoot(lock.startedAt, nowMs, bootTimeMs, bootToleranceMs)) {
    return false;
  }

  const getCommandLine = deps.getProcessCommandLine ?? readProcessCommandLine;
  const commandLine = getCommandLine(pid);
  if (commandLine) {
    return isKiriSupervisorCommandLine(commandLine);
  }

  // 命令行不可读时，用 status.json 的心跳与实例 ID 作为兜底。
  const readStatus =
    deps.readStatus ??
    (() => readJsonSafe<SupervisorStatusRecord>(path.join(root, 'state', 'status.json'), {}));
  const status = readStatus();
  if (!status || status.SupervisorPid !== pid) return false;
  if (
    lock.instanceId &&
    typeof status.SupervisorStartId === 'string' &&
    status.SupervisorStartId !== lock.instanceId
  ) {
    return false;
  }
  const updatedMs = typeof status.UpdatedAt === 'string' ? Date.parse(status.UpdatedAt) : NaN;
  if (!Number.isFinite(updatedMs)) return false;
  const heartbeatWindowMs = deps.heartbeatWindowMs ?? DEFAULT_HEARTBEAT_WINDOW_MS;
  return Math.abs(nowMs - updatedMs) <= heartbeatWindowMs;
}
