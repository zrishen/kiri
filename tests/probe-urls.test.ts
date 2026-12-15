import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { LatencySelector } from '../src/core/latency-selector';
import { probeSingleNodeDelay } from '../src/core/service-control';
import { loadSettings } from '../src/core/settings';
import {
  AUTO_SELECT_PROBE_URL,
  NODE_DELAY_PROBE_TIMEOUT_MS,
  NODE_DELAY_PROBE_URL,
} from '../src/shared/probes';
import { NodeDelayResult } from '../src/shared/types';

const servers: http.Server[] = [];
const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-probe-urls-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  return root;
}

async function listen(server: http.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('SakuraCat-aligned probe targets', () => {
  it('uses gstatic for the manual node delay test', async () => {
    const urls: string[] = [];
    const timeouts: string[] = [];
    const controller = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/proxies/sakura-000/delay') {
        urls.push(parsed.searchParams.get('url') || '');
        timeouts.push(parsed.searchParams.get('timeout') || '');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ delay: 123 }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    const controllerPort = await listen(controller);

    const root = makeRoot();
    writeJsonAtomic(path.join(root, 'config', 'settings.json'), { ControllerPort: controllerPort });
    fs.writeFileSync(path.join(root, 'state', 'controller-secret.txt'), 'test-secret\n', 'utf-8');

    const result = await probeSingleNodeDelay(root, 'sakura-000');

    expect(urls).toEqual([NODE_DELAY_PROBE_URL]);
    expect(timeouts).toEqual([String(NODE_DELAY_PROBE_TIMEOUT_MS)]);
    expect(NODE_DELAY_PROBE_URL).toBe('http://www.gstatic.com/generate_204');
    expect(NODE_DELAY_PROBE_TIMEOUT_MS).toBe(12_000);
    expect(result.status).toBe('ok');
    expect(result.delayMs).toBe(123);
  });

  it('uses cp.cloudflare.com/generate_204 for automatic selection', async () => {
    const probeDelay = vi.fn(
      async (tag: string): Promise<NodeDelayResult> => ({
        tag,
        status: 'ok',
        delayMs: 100,
        hint: '',
      }),
    );
    const ctrl = {
      getProxy: vi.fn(async () => ({ type: 'Trojan', now: 'sakura-000', all: [] })),
      probeDelay,
    };
    const root = makeRoot();
    const selector = new LatencySelector(root, loadSettings(root, false));

    const delay = await (
      selector as unknown as {
        probeControllerDelay(controller: unknown, tag: string, timeoutMs: number): Promise<number | null>;
      }
    ).probeControllerDelay(ctrl, 'sakura-000', 5000);

    expect(AUTO_SELECT_PROBE_URL).toBe('http://cp.cloudflare.com/generate_204');
    expect(probeDelay).toHaveBeenCalledWith('sakura-000', AUTO_SELECT_PROBE_URL, 5000);
    expect(delay).toBe(100);
  });
});
