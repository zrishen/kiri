import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { saveAndApplyKiriRules } from '../src/core/service-control';

describe('saveAndApplyKiriRules', () => {
  it('waits for the reloaded core before resolving', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-rule-reload-'));
    try {
      fs.mkdirSync(path.join(root, 'config'), { recursive: true });
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
        PublicPort: 58830,
        MixedPort: 52570,
        DnsPort: 52571,
        ControllerPort: port,
        TunEnabled: false,
        PhysicalInterface: '',
      });
      writeJsonAtomic(path.join(root, 'state', 'status.json'), { Phase: 'running', CorePid: 111 });
      const timer = setTimeout(() => {
        writeJsonAtomic(path.join(root, 'state', 'status.json'), { Phase: 'running', CorePid: 222 });
      }, 350);
      try {
        const res = await saveAndApplyKiriRules(root, [], ['google.com']);
        expect(res.ok).toBe(true);
        expect(res.message).toBe('规则已应用。');
      } finally {
        clearTimeout(timer);
      }
      expect(fs.existsSync(path.join(root, 'state', 'core-reload.request'))).toBe(true);
      const status = JSON.parse(
        fs.readFileSync(path.join(root, 'state', 'status.json'), 'utf-8'),
      ) as { CorePid?: number };
      expect(status.CorePid).toBe(222);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
