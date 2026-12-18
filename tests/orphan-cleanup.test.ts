import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { cleanupOrphanedKiriChildren } from '../src/core/orphan-cleanup';
import { isCommandLineForKiriRole } from '../src/core/process-identity';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure
    }
  }
});

describe('orphan child cleanup', () => {
  const root = 'C:\\kiri-root';

  it('matches child command lines by role and exact data root', () => {
    expect(
      isCommandLineForKiriRole(
        '"C:\\Apps\\Kiri\\resources\\bin\\sing-box.exe" run -D C:\\kiri-root -c C:\\kiri-root\\config\\config.json',
        'sing-box',
        root,
      ),
    ).toBe(true);
    expect(
      isCommandLineForKiriRole(
        '"C:\\Apps\\Kiri\\Kiri.exe" "C:\\Apps\\Kiri\\resources\\app.asar\\dist\\core\\gateway-worker.js" --root C:\\kiri-root --port 8799',
        'gateway',
        root,
      ),
    ).toBe(true);
    expect(
      isCommandLineForKiriRole(
        'C:\\Apps\\Kiri\\bin\\easytier-core.exe -r 127.0.0.1:15888 -c C:\\kiri-root\\state\\easytier.toml',
        'easytier',
        root,
      ),
    ).toBe(true);
    // Another root whose path merely shares a prefix must not match.
    expect(
      isCommandLineForKiriRole(
        'sing-box.exe run -D C:\\kiri-root2 -c C:\\kiri-root2\\config\\config.json',
        'sing-box',
        root,
      ),
    ).toBe(false);
    expect(
      isCommandLineForKiriRole(
        'C:\\Windows\\explorer.exe C:\\kiri-root',
        'gateway',
        root,
      ),
    ).toBe(false);
  });

  it('only kills live processes whose command line matches the recorded role and root', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-orphan-test-'));
    tempDirs.push(tempRoot);
    const stateDir = path.join(tempRoot, 'state');
    writeJsonAtomic(path.join(stateDir, 'runtime.json'), { CorePid: 111 });
    writeJsonAtomic(path.join(stateDir, 'gateway.json'), { Pid: 222 });
    writeJsonAtomic(path.join(stateDir, 'status.json'), { LanPid: 333, LanRelayPid: 444 });

    const commandLines: Record<number, string> = {
      111: 'C:\\Apps\\Kiri\\resources\\bin\\sing-box.exe run -D C:\\kiri-root -c C:\\kiri-root\\config\\config.json',
      444: 'C:\\Apps\\Kiri\\resources\\bin\\sing-box.exe run -D C:\\kiri-root -c C:\\kiri-root\\state\\lan-relay.json',
      // PID reused by an unrelated process.
      222: 'C:\\Windows\\System32\\notepad.exe C:\\kiri-root\\notes.txt',
      // EasyTier process is dead.
      333: 'C:\\Apps\\Kiri\\bin\\easytier-core.exe -c C:\\kiri-root\\state\\easytier.toml',
    };
    const killed: number[] = [];
    const logs: string[] = [];
    const cleaned = cleanupOrphanedKiriChildren(root, stateDir, {
      isPidAlive: (pid) => pid !== 333,
      readProcessCommandLine: (pid) => commandLines[pid] ?? null,
      killProcessTree: (pid) => killed.push(pid),
      log: (msg) => logs.push(msg),
    });

    expect(cleaned).toEqual([111, 444]);
    expect(killed).toEqual([111, 444]);
    expect(logs.some((line) => line.includes('Skipping stale gateway worker PID 222'))).toBe(true);
  });
});
