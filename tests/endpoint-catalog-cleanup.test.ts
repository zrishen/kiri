import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatLocalIsoTimestamp, writeJsonAtomic } from '../src/core/atomic-fs';
import {
  EndpointCatalogState,
  filterRetiredEndpoints,
  pruneEndpointCatalog,
  refreshAndRenderEndpoints,
} from '../src/core/endpoint-catalog';
import { DEFAULT_SETTINGS } from '../src/core/settings';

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

describe('endpoint catalog cleanup', () => {
  it('expires malformed retired tombstones instead of suppressing endpoints forever', () => {
    const nowSeconds = Date.now() / 1000;
    const catalog: EndpointCatalogState = {
      version: 2,
      hosts: {
        'node.test': {
          ips: { '1.1.1.1': { sources: ['dns'], first_seen: formatLocalIsoTimestamp(), last_seen: formatLocalIsoTimestamp() } },
          retired: {
            '1.1.1.1': { retired_at: 'not-a-date', reason: 'broken' },
            '2.2.2.2': { retired_at: formatLocalIsoTimestamp(), reason: 'recent' },
          },
        },
      },
      nodes: {},
    };
    const result = filterRetiredEndpoints(
      catalog,
      {
        'sakura-000': { tag: 'sakura-000', host: 'node.test', port: 443, sni: 'node.test', name: 'Node' },
      },
      7,
      nowSeconds,
    );
    expect(result.expired_tombstones).toBe(1);
    expect(catalog.hosts['node.test'].retired).toHaveProperty('2.2.2.2');
    expect(catalog.hosts['node.test'].retired).not.toHaveProperty('1.1.1.1');
    expect(catalog.hosts['node.test'].ips).toHaveProperty('1.1.1.1');
  });

  it('handles non-finite retention settings without poisoning catalog state', () => {
    const catalog: EndpointCatalogState = {
      version: 2,
      hosts: {
        'node.test': {
          ips: {
            '1.1.1.1': {
              sources: ['dns'],
              first_seen: formatLocalIsoTimestamp(),
              last_seen: formatLocalIsoTimestamp(),
              last_success: formatLocalIsoTimestamp(),
            },
          },
        },
      },
      nodes: {},
    };
    const cleanup = pruneEndpointCatalog(catalog, {}, {
      ...DEFAULT_SETTINGS,
      SakuraEndpointSuccessRetentionDays: Number.NaN,
      SakuraEndpointFailureRetentionDays: Number.NaN,
      SakuraEndpointHistoryPerHost: Number.NaN,
    });
    expect(Number.isFinite(Number(cleanup.success_retention_days))).toBe(true);
    expect(Number.isFinite(Number(cleanup.failure_retention_days))).toBe(true);
    expect(Number.isFinite(Number(cleanup.history_per_host))).toBe(true);
    expect(catalog.hosts['node.test'].ips).toHaveProperty('1.1.1.1');
  });

  it('clears stale endpoint probes when a node host/port/SNI changes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-endpoint-test-'));
    tempDirs.push(root);
    const baseSource = {
      version: 2,
      updated_at: formatLocalIsoTimestamp(),
      count: 1,
      entries: 1,
      outbounds: [
        {
          type: 'trojan' as const,
          tag: 'sakura-000',
          server: 'old.test',
          server_port: 443,
          password: 'pw',
          tls: { enabled: true, server_name: 'old.test', insecure: false },
        },
        {
          type: 'selector' as const,
          tag: 'sakura',
          outbounds: ['sakura-000'],
          default: 'sakura-000',
          interrupt_exist_connections: false,
        },
      ],
      names: { 'sakura-000': 'Node' },
      regions: [],
      region_groups: {},
      active_region: '美国',
    };
    writeJsonAtomic(path.join(root, 'state', 'sakura-outbounds.json'), {
      ...baseSource,
      outbounds: [
        { ...baseSource.outbounds[0], server: 'new.test', tls: { enabled: true, server_name: 'new.test' } },
        baseSource.outbounds[1],
      ],
    });
    const catalog: EndpointCatalogState = {
      version: 2,
      initialized_at: formatLocalIsoTimestamp(),
      hosts: {
        'old.test': { ips: { '1.2.3.4': { sources: ['dns'], first_seen: formatLocalIsoTimestamp(), last_seen: formatLocalIsoTimestamp() } } },
      },
      nodes: {
        'sakura-000': {
          host: 'old.test',
          port: 443,
          sni: 'old.test',
          name: 'Node',
          probes: {
            '1.2.3.4': { ok: true, total_ms: 12, checked_at: formatLocalIsoTimestamp() },
          },
        },
      },
    };
    writeJsonAtomic(path.join(root, 'state', 'sakura-endpoints.json'), catalog);
    await refreshAndRenderEndpoints(
      root,
      { ...DEFAULT_SETTINGS, PhysicalInterface: '' },
      {
        force: true,
        bindAddressOverride: '',
        dnsResolverFn: async () => ['5.6.7.8'],
        probeFn: async () => ({ ok: true, tcp_ms: 1, tls_ms: 1, total_ms: 2 }),
      },
    );
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'state', 'sakura-endpoints.json'), 'utf-8'));
    expect(saved.nodes['sakura-000'].host).toBe('new.test');
    expect(saved.nodes['sakura-000'].sni).toBe('new.test');
    expect(Object.keys(saved.nodes['sakura-000'].probes)).toEqual(['5.6.7.8']);
  });
});
