import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { isKiriSupervisorCommandLine } from '../src/core/process-identity';
import { collectDashboardSnapshot } from '../src/core/service-control';
import {
  isSupervisorLockActive,
  isTimestampBeforeBoot,
  SupervisorLockRecord,
} from '../src/core/supervisor-lock';

const NOW = Date.parse('2026-12-18T08:21:00.000Z');
const BOOT = Date.parse('2026-12-18T00:20:00.000Z');
const ROOT = 'C:\\kiri-test-root';

function check(
  lock: SupervisorLockRecord,
  overrides: Partial<{
    alive: boolean;
    commandLine: string | null;
    status: Record<string, unknown> | null;
  }> = {},
) {
  const alive = overrides.alive ?? true;
  return isSupervisorLockActive(ROOT, lock, {
    selfPid: 99999,
    now: () => NOW,
    bootTimeMs: () => BOOT,
    isPidAlive: () => alive,
    getProcessCommandLine: () => (overrides.commandLine === undefined ? null : overrides.commandLine),
    readStatus: () => (overrides.status ?? null) as never,
  });
}

describe('supervisor lock validation', () => {
  it('ignores a lock from a previous boot even when its PID is alive again', () => {
    const lock = { pid: 21040, startedAt: '2026-12-17T08:26:04.000Z' };
    expect(isTimestampBeforeBoot(lock.startedAt, NOW, BOOT)).toBe(true);
    expect(
      check(lock, { alive: true, commandLine: 'C:\\Windows\\explorer.exe' }),
    ).toBe(false);
  });

  it('rejects a same-boot PID reused by an unrelated process', () => {
    const lock = { pid: 21040, startedAt: '2026-12-18T08:21:15.000Z' };
    expect(check(lock, { alive: true, commandLine: 'C:\\Program Files\\Other\\app.exe --tray' })).toBe(false);
  });

  it('detects a real live Kiri supervisor for unpacked and portable launches', () => {
    const lock = { pid: 21040, startedAt: '2026-12-18T08:21:15.000Z', instanceId: 'abc' };
    expect(
      check(lock, {
        alive: true,
        commandLine:
          '"C:\\Users\\u\\AppData\\Local\\Programs\\Kiri\\Kiri.exe" "C:\\Users\\u\\AppData\\Local\\Programs\\Kiri\\resources\\app.asar\\dist\\core\\supervisor.js" --root "C:\\Users\\u\\AppData\\Local\\kiri\\workspace"',
      }),
    ).toBe(true);
    expect(
      check(lock, {
        alive: true,
        commandLine: '"D:\\Portable\\Kiri.exe" --supervisor --root "D:\\kiri\\workspace"',
      }),
    ).toBe(true);
  });

  it('does not confuse Kiri GUI or helper processes with a supervisor', () => {
    const lock = { pid: 21040, startedAt: '2026-12-18T08:21:15.000Z' };
    expect(
      check(lock, {
        alive: true,
        commandLine: '"C:\\Apps\\Kiri\\Kiri.exe" --root "C:\\Users\\u\\AppData\\Local\\kiri\\workspace" --hidden',
      }),
    ).toBe(false);
    expect(
      check(lock, {
        alive: true,
        commandLine: '"C:\\Apps\\Kiri\\Kiri.exe" --helper --root "C:\\Users\\u\\AppData\\Local\\kiri\\workspace"',
      }),
    ).toBe(false);
  });

  it('returns inactive when the PID is dead, equals self, or the lock is malformed', () => {
    const lock = { pid: 21040, startedAt: '2026-12-18T08:21:15.000Z' };
    expect(check(lock, { alive: false, commandLine: 'Kiri.exe --supervisor' })).toBe(false);
    expect(
      isSupervisorLockActive(ROOT, lock, {
        selfPid: 21040,
        now: () => NOW,
        bootTimeMs: () => BOOT,
        isPidAlive: () => true,
        getProcessCommandLine: () => 'Kiri.exe --supervisor',
      }),
    ).toBe(false);
    expect(check({}, { alive: true })).toBe(false);
    expect(check({ pid: 0 }, { alive: true })).toBe(false);
  });

  it('falls back to status heartbeat/token when process command line is unavailable', () => {
    const lock = { pid: 21040, startedAt: '2026-12-18T08:21:15.000Z', instanceId: 'inst-1' };
    expect(
      check(lock, {
        alive: true,
        commandLine: null,
        status: {
          SupervisorPid: 21040,
          SupervisorStartId: 'inst-1',
          UpdatedAt: new Date(NOW - 1000).toISOString(),
        },
      }),
    ).toBe(true);
    expect(
      check(lock, {
        alive: true,
        commandLine: null,
        status: {
          SupervisorPid: 21040,
          SupervisorStartId: 'inst-other',
          UpdatedAt: new Date(NOW - 1000).toISOString(),
        },
      }),
    ).toBe(false);
    expect(
      check(lock, {
        alive: true,
        commandLine: null,
        status: {
          SupervisorPid: 21040,
          SupervisorStartId: 'inst-1',
          UpdatedAt: new Date(NOW - 120_000).toISOString(),
        },
      }),
    ).toBe(false);
  });

  it('recognizes supervisor.js and --supervisor command lines', () => {
    expect(isKiriSupervisorCommandLine('electron.exe D:\\code\\kiri\\dist\\core\\supervisor.js --root D:\\x')).toBe(true);
    expect(isKiriSupervisorCommandLine('Kiri.exe --supervisor --root D:\\x')).toBe(true);
    expect(isKiriSupervisorCommandLine('Kiri.exe --supervisor-mode --root D:\\x')).toBe(false);
    expect(isKiriSupervisorCommandLine('Kiri.exe --helper --root D:\\x')).toBe(false);
  });

  it('treats status.json left from a previous boot as stale in dashboard snapshots', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-stale-status-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58799,
        MixedPort: 52550,
        DnsPort: 52553,
        ControllerPort: 52540,
        TunName: 'kiri-shadow-tun',
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'status.json'), {
        Phase: 'running',
        SupervisorPid: process.pid,
        CorePid: process.pid,
        LanPid: process.pid,
        UpdatedAt: '2020-01-01T00:00:00.000Z',
      });
      const snap = await collectDashboardSnapshot(tempRoot, false);
      expect(snap.service.phase).toBe('');
      expect(snap.service.supervisorPid).toBeNull();
      expect(snap.service.corePid).toBeNull();
      expect(snap.service.lanPid).toBeNull();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
