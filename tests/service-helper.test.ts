import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import * as network from '../src/core/network';
import {
  collectDashboardSnapshot,
  getHelperLaunchSpec,
  startKiriService,
} from '../src/core/service-control';
import {
  callHelperAction,
  pingHelper,
  startHelperServer,
} from '../src/core/service-helper';

function rawLoopbackRequest(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, family: 4, method, path: urlPath, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('service-helper loopback IPC', () => {
  it('builds launch specs cleanly for unpacked, portable, and dev executables', () => {
    const unpacked = getHelperLaunchSpec('D:\\code\\kiri', {}, 'D:\\Apps\\Kiri\\Kiri.exe', 'D:\\code\\kiri');
    expect(unpacked).toEqual({
      executable: 'D:\\Apps\\Kiri\\Kiri.exe',
      args: ['--helper', '--root', 'D:\\code\\kiri'],
    });

    const portable = getHelperLaunchSpec(
      'D:\\code\\kiri',
      { PORTABLE_EXECUTABLE_FILE: 'D:\\Portable\\Kiri.exe' },
      'C:\\Temp\\x\\Kiri.exe',
      'D:\\code\\kiri',
    );
    expect(portable).toEqual({
      executable: 'D:\\Portable\\Kiri.exe',
      args: ['--helper', '--root', 'D:\\code\\kiri'],
    });

    const dev = getHelperLaunchSpec('D:\\code\\kiri', {}, 'D:\\code\\kiri\\node_modules\\electron\\dist\\electron.exe', 'D:\\code\\kiri');
    expect(dev.args).toEqual(['D:\\code\\kiri', '--helper', '--root', 'D:\\code\\kiri']);
  });

  it('enforces token auth over 127.0.0.1 ephemeral port and delegates privileged TUN actions seamlessly', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-helper-test-'));
    writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
      PublicPort: 58798,
      MixedPort: 52551,
      ControllerPort: 52541,
      DnsPort: 52554,
      TunName: 'kiri-helper-shadow-tun',
      TunEnabled: true,
    });

    const calls: string[] = [];
    const handle = await startHelperServer({
      root: tempRoot,
      allowUnprivileged: true,
      handlers: {
        start: async () => {
          calls.push('start');
          return { ok: true, message: 'started via helper' };
        },
        stop: async () => {
          calls.push('stop');
          return { ok: true, message: 'stopped via helper' };
        },
        restart: async () => {
          calls.push('restart');
          return { ok: true, message: 'restarted via helper' };
        },
        enableAutostart: async () => ({ ok: true, message: 'enabled' }),
        disableAutostart: async () => ({ ok: true, message: 'disabled' }),
        saveAndApplyRules: async (direct, foreign) => {
          calls.push(`rules:${direct.length}/${foreign.length}`);
          return { ok: true, message: 'rules applied via helper' };
        },
        setTunEnabled: async (enabled) => {
          calls.push(`tun:${enabled}`);
          return { ok: true, message: `tun=${enabled}` };
        },
        uninstall: async () => ({ ok: true, message: 'uninstalled' }),
      },
    });

    const elevatedSpy = vi.spyOn(network, 'isProcessElevated').mockReturnValue(false);
    try {
      // Unauthenticated and wrong-token requests must be rejected with 401
      const noAuth = await rawLoopbackRequest(handle.port, 'GET', '/ping');
      expect(noAuth.status).toBe(401);

      const badAuth = await rawLoopbackRequest(handle.port, 'GET', '/ping', { 'X-Kiri-Token': 'wrong-token' });
      expect(badAuth.status).toBe(401);

      // Authenticated ping succeeds
      const ping = await pingHelper(tempRoot, 1000);
      expect(ping.running).toBe(true);
      expect(ping.pid).toBe(process.pid);
      expect(ping.port).toBe(handle.port);

      // Authenticated action calls work
      const rulesRes = await callHelperAction(tempRoot, '/action/rules/save-and-apply', {
        directDomains: ['qq.com'],
        foreignDomains: ['google.com', 'github.com'],
      });
      expect(rulesRes).toEqual({ ok: true, message: 'rules applied via helper' });

      // Unknown path returns 404
      const missingRes = await callHelperAction(tempRoot, '/action/nonexistent');
      expect(missingRes.ok).toBe(false);

      // Non-elevated startKiriService delegates through helper IPC automatically
      const startRes = await startKiriService(tempRoot);
      expect(startRes).toEqual({ ok: true, message: 'started via helper' });
      expect(calls).toEqual(['rules:1/2', 'start']);

      // Dashboard snapshot recognizes running helper
      const snap = await collectDashboardSnapshot(tempRoot, false);
      expect(snap.helper.running).toBe(true);
      expect(snap.helper.pid).toBe(process.pid);
      expect(snap.canControlService).toBe(true);
    } finally {
      elevatedSpy.mockRestore();
      await handle.close();
      const afterClose = await pingHelper(tempRoot, 300);
      expect(afterClose.running).toBe(false);
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Ignore transient Windows Defender/icacls lock on temp directory cleanup
      }
    }
  });
});
