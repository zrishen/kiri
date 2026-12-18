import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanStaleProbeProcesses, isIsolatedProbeCommandLine } from '../src/core/isolated-probes';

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

describe('isolated probe process cleanup', () => {
  it('matches sing-box command lines only for the exact probe config path', () => {
    expect(
      isIsolatedProbeCommandLine(
        'sing-box.exe run -D C:\\kiri -c C:\\kiri\\work\\isolated-probes-ab12cd\\probe-config.json',
        'C:\\kiri\\work\\isolated-probes-ab12cd\\probe-config.json',
      ),
    ).toBe(true);
    expect(
      isIsolatedProbeCommandLine(
        'sing-box.exe run -D C:\\kiri -c C:\\kiri\\work\\isolated-probes-other\\probe-config.json',
        'C:\\kiri\\work\\isolated-probes-ab12cd\\probe-config.json',
      ),
    ).toBe(false);
    expect(isIsolatedProbeCommandLine('C:\\Windows\\explorer.exe', 'C:\\x\\probe-config.json')).toBe(false);
  });

  it('removes stale probe directories without killing a PID reused by another process', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-probe-cleanup-'));
    tempDirs.push(root);
    const probeDir = path.join(root, 'work', 'isolated-probes-stale');
    fs.mkdirSync(probeDir, { recursive: true });
    // Simulate a stale pid.txt pointing at a live unrelated process (ourselves).
    fs.writeFileSync(path.join(probeDir, 'pid.txt'), String(process.pid), 'utf-8');
    fs.writeFileSync(path.join(probeDir, 'probe-config.json'), '{}', 'utf-8');

    expect(() => cleanStaleProbeProcesses(root)).not.toThrow();
    expect(fs.existsSync(probeDir)).toBe(false);
  });
});
