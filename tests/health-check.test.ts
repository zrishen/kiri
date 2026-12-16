import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { generateSingBoxConfig } from '../src/core/config-generator';
import { LatencySelector } from '../src/core/latency-selector';
import { loadSettings } from '../src/core/settings';
import { HEALTH_CHECK_DOWNLOAD_DOMAIN } from '../src/shared/domains';

const servers: http.Server[] = [];
const roots: string[] = [];

function writeOutbounds(root: string): void {
  writeJsonAtomic(path.join(root, 'state', 'sakura-outbounds.json'), {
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
  });
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-health-check-'));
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
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('health check routing', () => {
  it('pins the download probe to sakura before clash modes and the domestic fallback', async () => {
    const root = makeRoot();
    writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
      PublicPort: 58800,
      MixedPort: 52560,
      DnsPort: 52561,
      ControllerPort: 52562,
      TunEnabled: false,
      PhysicalInterface: '',
      DirectDomains: [],
      ForeignDomains: [],
      DomesticUpstream: {
        type: 'vless',
        server: '198.51.100.10',
        server_port: 443,
        uuid: '00000000-0000-0000-0000-000000000000',
      },
    });
    writeOutbounds(root);

    const gen = await generateSingBoxConfig(root, {
      skipSingBoxCheck: true,
      skipAdapterCheck: true,
      skipEndpointRefresh: true,
      directDnsOverride: '192.168.1.1',
    });
    const cfg = JSON.parse(fs.readFileSync(gen.configPath, 'utf-8')) as {
      route: { final: string; rules: Array<Record<string, unknown>> };
    };
    const rules = cfg.route.rules;
    const healthIndex = rules.findIndex(
      (rule) =>
        Array.isArray(rule.domain_suffix) &&
        (rule.domain_suffix as string[]).includes(HEALTH_CHECK_DOWNLOAD_DOMAIN) &&
        rule.outbound === 'sakura',
    );
    expect(healthIndex).toBeGreaterThanOrEqual(0);
    const directModeIndex = rules.findIndex((rule) => rule.clash_mode === 'Direct');
    const domesticModeIndex = rules.findIndex((rule) => rule.clash_mode === 'Domestic');
    expect(healthIndex).toBeLessThan(directModeIndex);
    expect(healthIndex).toBeLessThan(domesticModeIndex);
    expect(cfg.route.final).toBe('domestic');
  });

  it('sends the health download probe to speed.cloudflare.com through the mixed port', async () => {
    const connects: string[] = [];
    const mixed = http.createServer();
    mixed.on('connect', (req, socket) => {
      connects.push(String(req.url || ''));
      socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
    });
    const mixedPort = await listen(mixed);

    const controller = http.createServer((req, res) => {
      const url = String(req.url || '');
      if (url === '/proxies/sakura') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ type: 'Selector', now: 'sakura-region-us', all: ['sakura-region-us'] }));
        return;
      }
      if (url === '/proxies/sakura-region-us') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ type: 'Selector', now: 'sakura-000', all: ['sakura-000'] }));
        return;
      }
      if (url.startsWith('/proxies/sakura-000/delay')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ delay: 37 }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    const controllerPort = await listen(controller);

    const root = makeRoot();
    writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
      PublicPort: 58801,
      MixedPort: mixedPort,
      DnsPort: 52563,
      ControllerPort: controllerPort,
      TunEnabled: false,
      SakuraProbeTimeoutSeconds: 2,
    });
    fs.writeFileSync(path.join(root, 'state', 'controller-secret.txt'), 'test-secret\n', 'utf-8');
    writeOutbounds(root);
    writeJsonAtomic(path.join(root, 'state', 'sakura-health.json'), {
      next_recovery_at: Math.floor(Date.now() / 1000) + 3600,
    });

    const selector = new LatencySelector(root, loadSettings(root, false));
    const record = await selector.healthCheckOnce();

    expect(record).not.toBeNull();
    expect(record?.tag).toBe('sakura-000');
    expect(record?.latency_ms).toBeNull();
    expect(connects).toContain(`${HEALTH_CHECK_DOWNLOAD_DOMAIN}:443`);
    const savedHealth = JSON.parse(
      fs.readFileSync(path.join(root, 'state', 'sakura-health.json'), 'utf-8'),
    );
    expect(savedHealth.last_health.latency_ms).toBeNull();
  });

  it('records a full scan attempt even when every probe fails', async () => {
    const controller = http.createServer((req, res) => {
      const url = String(req.url || '');
      res.setHeader('Content-Type', 'application/json');
      if (url === '/configs') {
        res.end(JSON.stringify({ mode: 'Rule' }));
        return;
      }
      if (url === '/proxies/sakura') {
        res.end(JSON.stringify({ type: 'Selector', now: 'sakura-region-us', all: ['sakura-region-us'] }));
        return;
      }
      if (url === '/proxies/sakura-region-us') {
        res.end(JSON.stringify({ type: 'Selector', now: 'sakura-000', all: ['sakura-000'] }));
        return;
      }
      if (url === '/proxies/sakura-000') {
        res.end(JSON.stringify({ type: 'Trojan', name: 'sakura-000', all: [] }));
        return;
      }
      if (url.startsWith('/proxies/sakura-000/delay')) {
        res.statusCode = 504;
        res.end(JSON.stringify({ message: 'Timeout' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    const controllerPort = await listen(controller);

    const root = makeRoot();
    writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
      PublicPort: 58803,
      MixedPort: 52567,
      DnsPort: 52568,
      ControllerPort: controllerPort,
      TunEnabled: false,
      SakuraSelectionRegions: ['美国'],
      SakuraProbeTimeoutSeconds: 1,
    });
    fs.writeFileSync(path.join(root, 'state', 'controller-secret.txt'), 'test-secret\n', 'utf-8');
    writeOutbounds(root);

    const selector = new LatencySelector(root, loadSettings(root, false));
    const result = await selector.selectOnce({ apply: true });

    expect(result).toBeNull();
    expect((selector as unknown as { lastFullScanAt: number }).lastFullScanAt).toBeGreaterThan(0);
  });

  it('does not advance the scan schedule when the controller is unreachable', async () => {
    const probePort = await new Promise<number>((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as { port: number }).port;
        srv.close(() => resolve(port));
      });
    });
    const root = makeRoot();
    writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
      PublicPort: 58804,
      MixedPort: 52569,
      DnsPort: 52570,
      ControllerPort: probePort,
      TunEnabled: false,
      SakuraSelectionRegions: ['美国'],
      SakuraProbeTimeoutSeconds: 1,
    });
    fs.writeFileSync(path.join(root, 'state', 'controller-secret.txt'), 'test-secret\n', 'utf-8');
    writeOutbounds(root);

    const selector = new LatencySelector(root, loadSettings(root, false));
    const result = await selector.selectOnce({ apply: true });

    expect(result).toBeNull();
    expect((selector as unknown as { lastFullScanAt: number }).lastFullScanAt).toBe(0);
  });

  it('runs a full scan at startup and on its own interval regardless of the removed failover-only setting', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const root = makeRoot();
    writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
      PublicPort: 58802,
      MixedPort: 52564,
      DnsPort: 52565,
      ControllerPort: 52566,
      TunEnabled: false,
      SakuraLatencyIntervalMinutes: 1,
      SakuraHealthCheckMinutes: 1,
      SakuraFailoverOnly: true,
    });

    const selector = new LatencySelector(root, loadSettings(root, false));
    let scans = 0;
    let checks = 0;
    vi.spyOn(selector, 'selectOnce').mockImplementation(async () => {
      scans += 1;
      (selector as unknown as { lastFullScanAt: number }).lastFullScanAt = Date.now();
      return null;
    });
    vi.spyOn(selector, 'healthCheckOnce').mockImplementation(async () => {
      checks += 1;
      (selector as unknown as { lastHealthCheckAt: number }).lastHealthCheckAt = Date.now();
      return null;
    });

    selector.start();
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(scans).toBe(1);
      expect(checks).toBe(0);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(checks).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(scans).toBe(2);
    } finally {
      selector.stop();
    }
  });
});
