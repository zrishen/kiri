import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stableStringify, writeJsonAtomic } from '../src/core/atomic-fs';
import { generateSingBoxConfig } from '../src/core/config-generator';
import {
  EndpointCatalogState,
  mergeHostIps,
  pruneEndpointCatalog,
  renderRuntimeOutbounds,
} from '../src/core/endpoint-catalog';
import { OutboundsPayload } from '../src/core/subscription';
import { parseDomainLines, validateDomainList } from '../src/shared/domains';
import { AUTO_SELECT_PROBE_URL } from '../src/shared/probes';
import { sanitizeLogLine } from '../src/shared/sanitize';

describe('domains, sanitizer, endpoint catalog, and config generator', () => {
  it('validates domain lines, strips comments, deduplicates, and rejects invalid URLs', () => {
    const res = parseDomainLines('# comment\n  .Example.COM. \nexample.com\ngithub.com\n', '测试');
    expect(res.ok).toBe(true);
    expect(res.domains).toEqual(['example.com', 'github.com']);

    const bad = parseDomainLines('https://bad.com\n', '测试');
    expect(bad.ok).toBe(false);
    expect(() => validateDomainList(['*.wildcard.com'], '测试')).toThrow();
  });

  it('sanitizes URLs and Bearer tokens from log lines', () => {
    const clean = sanitizeLogLine('Fetch https://sub.example.com/feed?token=abc with Bearer secret123');
    expect(clean).toBe('Fetch [URL] with Bearer [REDACTED]');
  });

  it('renders fastest 3 healthy endpoints into per-node urltest and prunes expired history', () => {
    const nowIso = new Date().toISOString();
    const source: OutboundsPayload = {
      version: 2,
      updated_at: nowIso,
      count: 1,
      entries: 1,
      outbounds: [
        {
          type: 'trojan',
          tag: 'sakura-000',
          server: 'node.example.net',
          server_port: 443,
          password: 'pw',
          domain_resolver: 'china-dns',
          tls: { enabled: true, server_name: 'node.example.net', insecure: false },
        },
        { type: 'selector', tag: 'sakura-region-us', outbounds: ['sakura-000'], default: 'sakura-000', interrupt_exist_connections: false },
        { type: 'selector', tag: 'sakura', outbounds: ['sakura-region-us'], default: 'sakura-region-us', interrupt_exist_connections: false },
      ],
      names: { 'sakura-000': '美国 01' },
      regions: [{ name: '美国', code: 'us', group: 'sakura-region-us', count: 1, nodes: ['sakura-000'] }],
      region_groups: { 美国: { name: '美国', code: 'us', group: 'sakura-region-us', count: 1, nodes: ['sakura-000'] } },
      active_region: '美国',
    };

    const catalog: EndpointCatalogState = {
      version: 2,
      updated_at: nowIso,
      hosts: {},
      nodes: {
        'sakura-000': {
          host: 'node.example.net',
          port: 443,
          sni: 'node.example.net',
          name: '美国 01',
          probes: {
            '1.1.1.1': { ok: true, total_ms: 80, checked_at: nowIso },
            '2.2.2.2': { ok: true, total_ms: 30, checked_at: nowIso },
            '3.3.3.3': { ok: true, total_ms: 50, checked_at: nowIso },
            '4.4.4.4': { ok: true, total_ms: 120, checked_at: nowIso },
          },
        },
      },
    };
    mergeHostIps(catalog, 'node.example.net', ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4'], 'dns');

    const rendered = renderRuntimeOutbounds(source, catalog, 5, 60);
    const urltest = rendered.outbounds.find(
      (o) => (o as { tag?: string; type?: string }).tag === 'sakura-000' && (o as { type?: string }).type === 'urltest',
    ) as { outbounds?: string[]; url?: string } | undefined;
    expect(urltest?.outbounds).toEqual(['sakura-000-ep1', 'sakura-000-ep2', 'sakura-000-ep3']);
    expect(urltest?.url).toBe(AUTO_SELECT_PROBE_URL);

    const ep1 = rendered.outbounds.find((o) => (o as { tag?: string }).tag === 'sakura-000-ep1') as { server?: string };
    expect(ep1.server).toBe('2.2.2.2');

    const cleanup = pruneEndpointCatalog(catalog, {
      'sakura-000': { tag: 'sakura-000', host: 'node.example.net', port: 443, sni: 'node.example.net', name: '美国 01' },
    }, { SakuraEndpointHistoryPerHost: 2 });
    expect(cleanup.removed_capped).toBe(2);
  });

  it('generates canonical sing-box split-routing config in isolated shadow root', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-cfg-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PhysicalInterface: 'WLAN',
        TunEnabled: true,
        DirectDomains: ['qq.com'],
        ForeignDomains: ['google.com'],
        DomesticUpstream: { type: 'vless', server: '203.0.113.10', server_port: 443, uuid: '00000000-0000-0000-0000-000000000000' },
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-outbounds.json'), {
        version: 2,
        updated_at: new Date().toISOString(),
        count: 1,
        entries: 1,
        outbounds: [
          {
            type: 'trojan',
            tag: 'sakura-000',
            server: '198.51.100.5',
            server_port: 443,
            password: 'test',
            domain_resolver: 'china-dns',
            tls: { enabled: true, server_name: 'node.test', insecure: false },
          },
          { type: 'selector', tag: 'sakura', outbounds: ['sakura-000'], default: 'sakura-000', interrupt_exist_connections: false },
        ],
        names: { 'sakura-000': 'Test Node' },
        regions: [],
        region_groups: {},
        active_region: '美国',
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'runtime-outbounds.json'), {
        updated_at: new Date().toISOString(),
        region: '运行时',
        group: 'runtime',
        names: { 'runtime-000': 'Test Node' },
        entry_meta: {
          'runtime-000': { source: 'sakura-helper-endpoint', verified_at: new Date().toISOString() },
        },
        nodes: [
          {
            type: 'trojan',
            tag: 'runtime-000',
            server: 'rt.example.net',
            server_port: 8443,
            password: 'test',
            tls: { enabled: true, server_name: 'node.test' },
          },
        ],
      });

      const gen = await generateSingBoxConfig(tempRoot, {
        skipSingBoxCheck: true,
        skipAdapterCheck: true,
        skipEndpointRefresh: true,
        directDnsOverride: '192.168.1.1',
      });

      const cfg = JSON.parse(fs.readFileSync(gen.configPath, 'utf-8'));
      const sakuraNode = cfg.outbounds.find((o: { tag?: string }) => o.tag === 'sakura-000');
      expect(sakuraNode?.server).toBe('rt.example.net');
      expect(sakuraNode?.server_port).toBe(8443);
      const runtimeNode = cfg.outbounds.find((o: { tag?: string }) => o.tag === 'runtime-000');
      expect(runtimeNode).toBeTruthy();
      expect(runtimeNode.server_port).toBe(8443);
      expect(runtimeNode.source).toBeUndefined();
      expect(runtimeNode.verified_at).toBeUndefined();
      expect(cfg.inbounds[0].type).toBe('tun');
      expect(cfg.inbounds[0].interface_name).toBe('tun');
      expect(cfg.route.final).toBe('domestic');
      expect(cfg.dns.servers.some((s: { tag: string }) => s.tag === 'direct-dns')).toBe(true);
      expect(sakuraNode.detour).toBeUndefined();
      expect(runtimeNode.detour).toBeUndefined();
      expect(stableStringify({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}\n');

      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.local.json'), { SakuraViaDomestic: true });
      const chained = await generateSingBoxConfig(tempRoot, {
        skipSingBoxCheck: true,
        skipAdapterCheck: true,
        skipEndpointRefresh: true,
        directDnsOverride: '192.168.1.1',
      });
      const chainedCfg = JSON.parse(fs.readFileSync(chained.configPath, 'utf-8'));
      const chainedSakura = chainedCfg.outbounds.find((o: { tag?: string }) => o.tag === 'sakura-000');
      const chainedRuntime = chainedCfg.outbounds.find((o: { tag?: string }) => o.tag === 'runtime-000');
      const domesticOutbound = chainedCfg.outbounds.find((o: { tag?: string }) => o.tag === 'domestic');
      expect(chainedSakura.detour).toBe('domestic');
      expect(chainedSakura.bind_interface).toBeUndefined();
      expect(chainedRuntime.detour).toBe('domestic');
      expect(chainedRuntime.bind_interface).toBeUndefined();
      expect(domesticOutbound.detour).toBeUndefined();
      expect(domesticOutbound.bind_interface).toBe('WLAN');
      const chainedSelector = chainedCfg.outbounds.find((o: { tag?: string }) => o.tag === 'sakura');
      expect(chainedSelector.detour).toBeUndefined();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
