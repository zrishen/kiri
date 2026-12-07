import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { restoreManualNodeSelection } from '../src/core/selection-restore';

const servers: http.Server[] = [];
const roots: string[] = [];

function makeRoot(selection: Record<string, unknown> | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-selection-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'controller-secret.txt'), 'test-secret\n', 'utf-8');
  if (selection) {
    fs.writeFileSync(
      path.join(root, 'state', 'sakura-selection.json'),
      JSON.stringify(selection),
      'utf-8',
    );
  }
  return root;
}

async function startController(onSet: (tag: string, body: unknown) => void): Promise<number> {
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      const tag = decodeURIComponent(String(req.url || '').split('/')[2] || '');
      let body: unknown = null;
      try {
        body = data ? JSON.parse(data) : null;
      } catch {
        body = data;
      }
      onSet(tag, body);
      res.statusCode = 204;
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return addr.port;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('restoreManualNodeSelection', () => {
  it('re-applies the manual group and sakura selector after a core restart', async () => {
    const calls: Array<{ tag: string; body: unknown }> = [];
    const port = await startController((tag, body) => calls.push({ tag, body }));
    const root = makeRoot({
      ok: true,
      selection_mode: 'manual',
      group: 'runtime',
      tag: 'runtime-071',
      region: '运行时',
      name: '🇹🇼|台湾-IEPL 02',
    });

    const result = await restoreManualNodeSelection(root, port);

    expect(result).toEqual({ restored: true, group: 'runtime', tag: 'runtime-071' });
    expect(calls).toEqual([
      { tag: 'runtime', body: { name: 'runtime-071' } },
      { tag: 'sakura', body: { name: 'runtime' } },
    ]);
  });

  it('does nothing when the selection is not manual', async () => {
    const calls: Array<unknown> = [];
    const port = await startController((tag) => calls.push(tag));
    const root = makeRoot({ selection_mode: 'auto' });

    const result = await restoreManualNodeSelection(root, port);

    expect(result.restored).toBe(false);
    expect(result.reason).toBe('not-manual');
    expect(calls).toHaveLength(0);
  });

  it('does nothing when no selection file exists', async () => {
    const port = await startController(() => {});
    const root = makeRoot(null);

    const result = await restoreManualNodeSelection(root, port);

    expect(result.restored).toBe(false);
    expect(result.reason).toBe('no-selection');
  });

  it('reports set-group-failed when the controller rejects the group switch', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = req.url === '/proxies/runtime' ? 500 : 204;
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const root = makeRoot({ selection_mode: 'manual', group: 'runtime', tag: 'runtime-071' });

    const result = await restoreManualNodeSelection(root, port);

    expect(result.restored).toBe(false);
    expect(result.reason).toBe('set-group-failed');
  });
});
