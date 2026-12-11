import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { LatencySelector } from '../src/core/latency-selector';
import { selectKiriManualNode } from '../src/core/service-control';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { OutboundsPayload } from '../src/core/subscription';

const servers: http.Server[] = [];
const roots: string[] = [];

interface ControllerState {
  status: number;
  failTag?: string;
  calls: string[];
}

function outboundsPayload(): OutboundsPayload {
  return {
    version: 2,
    updated_at: '2026-01-01T00:00:00Z',
    count: 1,
    entries: 1,
    outbounds: [
      {
        type: 'trojan',
        tag: 'sakura-000',
        server: '198.51.100.5',
        server_port: 443,
        password: 'test',
        tls: { enabled: true, server_name: 'node.test', insecure: false },
      },
      {
        type: 'selector',
        tag: 'sakura',
        outbounds: ['sakura-000'],
        default: 'sakura-000',
        interrupt_exist_connections: false,
      },
    ],
    names: { 'sakura-000': 'Test Node' },
    regions: [],
    region_groups: {
      '美国': {
        name: '美国',
        code: 'us',
        group: 'sakura-region-us',
        count: 1,
        nodes: ['sakura-000'],
      },
    },
    active_region: '美国',
  };
}

function makeRoot(controllerPort: number): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-manual-selection-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
    PublicPort: 58799,
    MixedPort: 52550,
    DnsPort: 52553,
    ControllerPort: controllerPort,
    TunEnabled: false,
  });
  fs.writeFileSync(path.join(root, 'state', 'controller-secret.txt'), 'test-secret\n', 'utf-8');
  writeJsonAtomic(path.join(root, 'state', 'sakura-outbounds.json'), outboundsPayload());
  writeJsonAtomic(path.join(root, 'state', 'node-selection.json'), {
    mode: 'manual',
    scope: 'regions',
    node: 'sakura-000',
  });
  return root;
}

async function startController(state: ControllerState): Promise<number> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const tag = decodeURIComponent(String(req.url || '').split('/')[2] || '');
      state.calls.push(`${req.method} ${tag}`);
      res.statusCode = state.failTag === tag ? 500 : state.status;
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function unusedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function readState(root: string, file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, 'state', file), 'utf-8')) as Record<string, unknown>;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('manual node selection failure handling', () => {
  it('selectKiriManualNode reports failure and writes applied:false when the group switch is rejected', async () => {
    const state: ControllerState = { status: 204, failTag: 'sakura-region-us', calls: [] };
    const port = await startController(state);
    const root = makeRoot(port);

    const result = await selectKiriManualNode(root, 'sakura-000');

    expect(result.ok).toBe(false);
    const selection = readState(root, 'sakura-selection.json');
    expect(selection.ok).toBe(false);
    expect(selection.applied).toBe(false);
    expect(selection.error).toBeTruthy();
    expect(selection.tag).toBe('sakura-000');
    expect(readState(root, 'node-selection.json')).toMatchObject({ mode: 'manual', node: 'sakura-000' });
    expect(state.calls).toEqual(['PUT sakura-region-us']);
  });

  it('selectKiriManualNode marks applied only after both selector calls succeed', async () => {
    const state: ControllerState = { status: 204, calls: [] };
    const port = await startController(state);
    const root = makeRoot(port);

    const result = await selectKiriManualNode(root, 'sakura-000');

    expect(result.ok).toBe(true);
    const selection = readState(root, 'sakura-selection.json');
    expect(selection.applied).toBe(true);
    expect(selection.error).toBeUndefined();
    expect(selection.tag).toBe('sakura-000');
    expect(state.calls).toEqual(['PUT sakura-region-us', 'PUT sakura']);
  });

  it('applyManualSelection leaves manualAttempted unset after a controller failure so the next tick retries', async () => {
    const state: ControllerState = { status: 500, calls: [] };
    const port = await startController(state);
    const root = makeRoot(port);
    const selector = new LatencySelector(root, { ...DEFAULT_SETTINGS, ControllerPort: port });

    await expect(selector.applyManualSelection()).resolves.toBe(false);
    const failed = readState(root, 'sakura-selection.json');
    expect(failed.applied).toBe(false);
    expect(failed.error).toBeTruthy();
    expect((selector as unknown as { manualAttempted: string | null }).manualAttempted).toBeNull();

    state.status = 204;
    await expect(selector.applyManualSelection()).resolves.toBe(true);
    const applied = readState(root, 'sakura-selection.json');
    expect(applied.applied).toBe(true);
    expect((selector as unknown as { manualAttempted: string | null }).manualAttempted).toBe('sakura-000');
  });

  it('applyManualSelection does not mark applied when the sakura selector rejects the group', async () => {
    const state: ControllerState = { status: 204, failTag: 'sakura', calls: [] };
    const port = await startController(state);
    const root = makeRoot(port);
    const selector = new LatencySelector(root, { ...DEFAULT_SETTINGS, ControllerPort: port });

    await expect(selector.applyManualSelection()).resolves.toBe(false);

    const selection = readState(root, 'sakura-selection.json');
    expect(selection.applied).toBe(false);
    expect(String(selection.error)).toContain('sakura');
    expect((selector as unknown as { manualAttempted: string | null }).manualAttempted).toBeNull();
    expect(state.calls).toEqual(['PUT sakura-region-us', 'PUT sakura']);
  });

  it('applyManualSelection records a connection error instead of marking applied', async () => {
    const port = await unusedPort();
    const root = makeRoot(port);
    const selector = new LatencySelector(root, { ...DEFAULT_SETTINGS, ControllerPort: port });

    await expect(selector.applyManualSelection()).resolves.toBe(false);

    const selection = readState(root, 'sakura-selection.json');
    expect(selection.applied).toBe(false);
    expect(selection.error).toBeTruthy();
    expect((selector as unknown as { manualAttempted: string | null }).manualAttempted).toBeNull();
  });
});
