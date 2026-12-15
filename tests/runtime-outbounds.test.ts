import { describe, expect, it } from 'vitest';
import {
  bootstrapRuntimeOutboundsFromCache,
  loadRuntimeOutbounds,
  mergeRuntimeOutbounds,
  RUNTIME_GROUP_TAG,
  RUNTIME_REGION_CODE,
  RUNTIME_REGION_NAME,
  RuntimeOutboundsPayload,
  runtimeOutboundsPath,
  syncRuntimeOutboundsFromSubscription,
} from '../src/core/runtime-outbounds';
import { resolveRuntimeEntryServer } from '../src/core/runtime-entry-rules';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const runtime: RuntimeOutboundsPayload = {
  updated_at: '2026-12-07T15:00:00+08:00',
  region: RUNTIME_REGION_NAME,
  group: RUNTIME_GROUP_TAG,
  names: { 'runtime-000': '🇭🇰|香港-IEPL 02', 'runtime-001': '🇺🇸|美国-IEPL 01' },
  nodes: [
    {
      type: 'trojan',
      tag: 'runtime-000',
      server: 'iepl02.ioioioioioio.com',
      server_port: 20140,
      password: 'secret-a',
      tls: { enabled: true, server_name: 'hk.catxstar.com' },
    },
    {
      type: 'trojan',
      tag: 'runtime-001',
      server: 'iepl1.ioioioioioio.com',
      server_port: 20159,
      password: 'secret-b',
      tls: { enabled: true, server_name: 'us.catxstar.com', insecure: true },
    },
  ],
};

describe('runtime outbounds', () => {
  it('merges runtime nodes into a selector group and exposes it on the sakura selector', () => {
    const outbounds: Array<Record<string, unknown>> = [
      { type: 'direct', tag: 'direct' },
      { type: 'trojan', tag: 'sakura-000', server: 'a.example.com', server_port: 443 },
      {
        type: 'selector',
        tag: 'sakura-region-us',
        outbounds: ['sakura-000'],
        default: 'sakura-000',
      },
      { type: 'selector', tag: 'sakura', outbounds: ['sakura-region-us'], default: 'sakura-region-us' },
    ];

    const merged = mergeRuntimeOutbounds(outbounds, runtime);

    const runtimeSelector = merged.find(
      (item) => item.type === 'selector' && item.tag === RUNTIME_GROUP_TAG,
    ) as { outbounds: string[]; default: string } | undefined;
    expect(runtimeSelector).toBeTruthy();
    expect(runtimeSelector?.outbounds).toEqual(['runtime-000', 'runtime-001']);
    expect(runtimeSelector?.default).toBe('runtime-000');

    const sakura = merged.find((item) => item.tag === 'sakura') as { outbounds: string[] } | undefined;
    expect(sakura?.outbounds).toEqual(['sakura-region-us', RUNTIME_GROUP_TAG]);

    const runtimeNode = merged.find((item) => item.tag === 'runtime-000') as
      | { server: string; domain_resolver?: { server: string } }
      | undefined;
    expect(runtimeNode?.server).toBe('iepl02.ioioioioioio.com');
    expect(runtimeNode?.domain_resolver).toEqual({ server: 'china-dns' });

    // The source array must not be mutated.
    expect(outbounds.some((item) => item.tag === 'runtime-000')).toBe(false);
  });

  it('does not duplicate the group when it already exists', () => {
    const outbounds: Array<Record<string, unknown>> = [
      { type: 'selector', tag: RUNTIME_GROUP_TAG, outbounds: ['runtime-000'] },
    ];
    expect(mergeRuntimeOutbounds(outbounds, runtime)).toBe(outbounds);
  });

  it('loads and validates the runtime file from state', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-'));
    try {
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      fs.writeFileSync(runtimeOutboundsPath(root), JSON.stringify(runtime), 'utf-8');
      const loaded = loadRuntimeOutbounds(root);
      expect(loaded?.nodes.map((node) => node.tag)).toEqual(['runtime-000', 'runtime-001']);
      expect(loaded?.names['runtime-000']).toBe('🇭🇰|香港-IEPL 02');
      expect(loaded?.region).toBe(RUNTIME_REGION_NAME);
      expect(RUNTIME_REGION_CODE).toBe('rt');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('loads entry metadata without leaking it into sing-box outbounds', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-meta-'));
    try {
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      const payload: RuntimeOutboundsPayload = {
        ...runtime,
        entry_meta: {
          'runtime-000': { source: 'sakura-helper-endpoint', verified_at: '2026-12-14T10:00:00Z' },
        },
      };
      fs.writeFileSync(runtimeOutboundsPath(root), JSON.stringify(payload), 'utf-8');
      const loaded = loadRuntimeOutbounds(root);
      const loadedNode = loaded?.nodes.find((node) => node.tag === 'runtime-000');
      expect(loadedNode?.source).toBe('sakura-helper-endpoint');
      expect(loadedNode?.verified_at).toBe('2026-12-14T10:00:00Z');

      const merged = mergeRuntimeOutbounds(
        [
          { type: 'direct', tag: 'direct' },
          { type: 'selector', tag: 'sakura', outbounds: ['runtime'], default: 'runtime' },
        ],
        loaded!,
      );
      const outbound = merged.find((item) => item.tag === 'runtime-000') as Record<string, unknown>;
      expect(outbound.server).toBe('iepl02.ioioioioioio.com');
      expect(outbound.source).toBeUndefined();
      expect(outbound.verified_at).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns null for missing or invalid files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-empty-'));
    try {
      expect(loadRuntimeOutbounds(root)).toBeNull();
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      fs.writeFileSync(runtimeOutboundsPath(root), JSON.stringify({ nodes: [] }), 'utf-8');
      expect(loadRuntimeOutbounds(root)).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('chains runtime nodes through a detour and drops bind_interface', () => {
    const outbounds: Array<Record<string, unknown>> = [
      { type: 'direct', tag: 'direct' },
      { type: 'selector', tag: 'sakura', outbounds: ['runtime'], default: 'runtime' },
    ];
    const merged = mergeRuntimeOutbounds(outbounds, runtime, 'china-dns', '以太网 3', 'domestic');
    const runtimeNode = merged.find((item) => item.tag === 'runtime-000') as
      | { detour?: string; bind_interface?: string }
      | undefined;
    expect(runtimeNode?.detour).toBe('domestic');
    expect(runtimeNode?.bind_interface).toBeUndefined();
  });

  it('syncs runtime ports from a full subscription snapshot without leaking metadata', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-sync-'));
    try {
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      const payload: RuntimeOutboundsPayload = {
        updated_at: '2026-12-14T08:00:00Z',
        region: RUNTIME_REGION_NAME,
        group: RUNTIME_GROUP_TAG,
        names: {
          'runtime-000': '🇭🇰|香港-IEPL 02',
          'runtime-001': '🇺🇸|美国 01',
          'runtime-002': '🇯🇵 日本 2倍消耗',
        },
        entry_meta: {
          'runtime-000': { source: 'sakura-helper-memory', verified_at: '2026-12-14T07:00:00Z' },
          'runtime-001': { source: 'sakura-helper-endpoint', verified_at: '2026-12-14T07:00:00Z' },
        },
        nodes: [
          {
            type: 'trojan',
            tag: 'runtime-000',
            server: 'iepl02.ioioioioioio.com',
            server_port: 20140,
            password: 'secret-a',
            tls: { enabled: true, server_name: 'hk.catxstar.com' },
          },
          {
            type: 'trojan',
            tag: 'runtime-001',
            server: 'rt-us.example.net',
            server_port: 2000,
            password: 'old-pass',
            tls: { enabled: true, server_name: 'old.sni.test', insecure: true },
          },
          {
            type: 'trojan',
            tag: 'runtime-002',
            server: 'rt-jp.example.net',
            server_port: 3000,
            password: 'old-mult',
            tls: { enabled: true, server_name: 'old-mult.sni.test' },
          },
        ],
      };
      fs.writeFileSync(runtimeOutboundsPath(root), JSON.stringify(payload), 'utf-8');
      const nowIso = '2026-12-14T10:30:00Z';
      const result = syncRuntimeOutboundsFromSubscription(
        root,
        {
          outbounds: [
            {
              type: 'trojan',
              tag: 'sakura-000',
              server: 'sub.example.net',
              server_port: 443,
              password: 'new-pass',
              tls: { enabled: true, server_name: 'new.sni.test', insecure: false },
            },
            {
              type: 'trojan',
              tag: 'sakura-001',
              server: 'jp2.example.net',
              server_port: 8443,
              password: 'new-mult',
              tls: { enabled: true, server_name: 'jp2.sni.test', insecure: false },
            },
          ],
          names: { 'sakura-000': '🇺🇸|美国 01', 'sakura-001': '🇯🇵 日本 2倍消耗' },
        },
        nowIso,
      );
      expect(result).toEqual({ total: 3, matched: 2, portChanged: 2, serverChanged: 0, added: 0, updatedAt: nowIso });

      const raw = JSON.parse(fs.readFileSync(runtimeOutboundsPath(root), 'utf-8'));
      expect(raw.updated_at).toBe(nowIso);
      const us = raw.nodes.find((n: { tag: string }) => n.tag === 'runtime-001');
      expect(us.server).toBe('rt-us.example.net');
      expect(us.server_port).toBe(443);
      expect(us.password).toBe('new-pass');
      expect(us.tls.server_name).toBe('new.sni.test');
      expect(us.tls.insecure).toBe(true);
      expect(us.source).toBeUndefined();
      expect(us.verified_at).toBeUndefined();
      const mult = raw.nodes.find((n: { tag: string }) => n.tag === 'runtime-002');
      expect(mult.server_port).toBe(8443);
      expect(mult.password).toBe('new-mult');
      expect(raw.entry_meta['runtime-001']).toEqual({
        source: 'subscription-refresh',
        verified_at: nowIso,
      });
      expect(raw.entry_meta['runtime-002']).toEqual({
        source: 'subscription-refresh',
        verified_at: nowIso,
      });
      // Unmatched runtime entry keeps its old port and metadata.
      const hk = raw.nodes.find((n: { tag: string }) => n.tag === 'runtime-000');
      expect(hk.server_port).toBe(20140);
      expect(raw.entry_meta['runtime-000']).toEqual({
        source: 'sakura-helper-memory',
        verified_at: '2026-12-14T07:00:00Z',
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips ambiguous duplicate subscription names and is a no-op without a runtime file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-sync-empty-'));
    try {
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      const snapshot = {
        outbounds: [
          {
            type: 'trojan',
            tag: 'sakura-000',
            server_port: 443,
            password: 'pw',
            tls: { enabled: true, server_name: 'sni.test' },
          },
        ],
        names: { 'sakura-000': 'Node' },
      };
      expect(syncRuntimeOutboundsFromSubscription(root, snapshot, '2026-12-14T10:30:00Z')).toBeNull();
      expect(fs.existsSync(runtimeOutboundsPath(root))).toBe(false);

      fs.writeFileSync(
        runtimeOutboundsPath(root),
        JSON.stringify({
          updated_at: '2026-12-14T08:00:00Z',
          names: { 'runtime-000': 'Node' },
          nodes: [
            {
              type: 'trojan',
              tag: 'runtime-000',
              server: 'rt.example.net',
              server_port: 1000,
              password: 'pw',
              tls: { enabled: true, server_name: 'sni.test' },
            },
          ],
        }),
        'utf-8',
      );
      const duplicateSnapshot = {
        ...snapshot,
        outbounds: [
          ...snapshot.outbounds,
          {
            type: 'trojan',
            tag: 'sakura-001',
            server_port: 8443,
            password: 'pw',
            tls: { enabled: true, server_name: 'sni.test' },
          },
        ],
        names: { 'sakura-000': 'Node', 'sakura-001': 'Node' },
      };
      expect(syncRuntimeOutboundsFromSubscription(root, duplicateSnapshot, '2026-12-14T10:30:00Z')).toBeNull();
      const raw = JSON.parse(fs.readFileSync(runtimeOutboundsPath(root), 'utf-8'));
      expect(raw.nodes[0].server_port).toBe(1000);
      expect(raw.updated_at).toBe('2026-12-14T08:00:00Z');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('maps provider subscription hosts onto stable runtime entry servers', () => {
    expect(resolveRuntimeEntryServer('🇭🇰|香港-IEPL 02', 'Sclass-01.catcat321.com')).toBe(
      'iepl02.ioioioioioio.com',
    );
    expect(resolveRuntimeEntryServer('🇹🇼|台湾-进阶IEPL 01', 'Sclass-C2.catcat321.com')).toBe(
      'iepl003.ioioioioioio.com',
    );
    expect(resolveRuntimeEntryServer('🇦🇪|阿联酋-IEPL 01', 'Sclass-C2.catcat321.com')).toBe(
      'iepl1.ioioioioioio.com',
    );
    expect(resolveRuntimeEntryServer('🇭🇰|香港-中转 01', 'ddrr1.tube-cat.com')).toBe(
      'z1.ioioioioioio.com',
    );
    expect(resolveRuntimeEntryServer('🇯🇵|日本-中转 02', 'ddrr2.tube-cat.com')).toBe(
      'z2.ioioioioioio.com',
    );
    expect(resolveRuntimeEntryServer('🇭🇰|香港-直连', '36d.catcat321.com')).toBe(
      'dd.ioioioioioio.com',
    );
    expect(resolveRuntimeEntryServer('Custom', 'sub.example.net')).toBeNull();
  });

  it('creates runtime entries from subscription on a fresh installation and updates server fields', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-bootstrap-'));
    try {
      const nowIso = '2026-12-15T10:00:00Z';
      const result = syncRuntimeOutboundsFromSubscription(
        root,
        {
          outbounds: [
            {
              type: 'trojan',
              tag: 'sakura-000',
              server: 'Sclass-C2.catcat321.com',
              server_port: 20201,
              password: 'pw-1',
              tls: { enabled: true, server_name: 'hk.catxstar.com', insecure: true },
            },
            {
              type: 'trojan',
              tag: 'sakura-001',
              server: 'ddrr1.tube-cat.com',
              server_port: 26291,
              password: 'pw-2',
              tls: { enabled: true, server_name: 'r.hk11.cat.bilibili.com', insecure: true },
            },
            {
              type: 'trojan',
              tag: 'sakura-002',
              server: 'custom.example.net',
              server_port: 443,
              password: 'pw-3',
              tls: { enabled: true, server_name: 'custom.example.net', insecure: true },
            },
          ],
          names: {
            'sakura-000': '🇹🇼|台湾-进阶IEPL 01',
            'sakura-001': '🇭🇰|香港-中转 01',
            'sakura-002': 'Custom Node',
          },
        },
        nowIso,
      );
      expect(result).toEqual({
        total: 2,
        matched: 0,
        portChanged: 0,
        serverChanged: 0,
        added: 2,
        updatedAt: nowIso,
      });
      const created = loadRuntimeOutbounds(root);
      expect(created?.nodes.map((node) => node.server)).toEqual([
        'iepl003.ioioioioioio.com',
        'z1.ioioioioioio.com',
      ]);
      expect(created?.names['runtime-000']).toBe('🇹🇼|台湾-进阶IEPL 01');
      expect(created?.nodes[0].tls).toEqual({
        enabled: true,
        server_name: 'hk.catxstar.com',
        insecure: true,
      });
      expect(created?.entry_meta?.['runtime-000']?.source).toBe('subscription-refresh');

      // Existing entries get their server field healed and new nodes appended.
      fs.writeFileSync(
        runtimeOutboundsPath(root),
        JSON.stringify({
          updated_at: '2026-12-14T08:00:00Z',
          region: RUNTIME_REGION_NAME,
          group: RUNTIME_GROUP_TAG,
          names: {
            'runtime-000': '🇭🇰|香港-中转 01',
            'runtime-002': 'Custom Node',
          },
          nodes: [
            {
              type: 'trojan',
              tag: 'runtime-000',
              server: '114.37.213.69',
              server_port: 1000,
              password: 'old',
              tls: { enabled: true, server_name: 'old.sni', insecure: true },
            },
            {
              type: 'trojan',
              tag: 'runtime-002',
              server: 'rt-custom.example.net',
              server_port: 443,
              password: 'old-custom',
              tls: { enabled: true, server_name: 'custom.sni', insecure: true },
            },
          ],
        }),
        'utf-8',
      );
      const refreshed = syncRuntimeOutboundsFromSubscription(
        root,
        {
          outbounds: [
            {
              type: 'trojan',
              tag: 'sakura-000',
              server: 'ddrr1.tube-cat.com',
              server_port: 26291,
              password: 'new-pw',
              tls: { enabled: true, server_name: 'new.sni', insecure: true },
            },
            {
              type: 'trojan',
              tag: 'sakura-001',
              server: 'Sclass-01.catcat321.com',
              server_port: 20140,
              password: 'pw-uae',
              tls: { enabled: true, server_name: 'hk.catxstar.com', insecure: true },
            },
          ],
          names: {
            'sakura-000': '🇭🇰|香港-中转 01',
            'sakura-001': '🇦🇪|阿联酋-IEPL 02',
          },
        },
        nowIso,
      );
      expect(refreshed).toEqual({
        total: 3,
        matched: 1,
        portChanged: 1,
        serverChanged: 1,
        added: 1,
        updatedAt: nowIso,
      });
      const updated = loadRuntimeOutbounds(root);
      expect(updated?.nodes[0].server).toBe('z1.ioioioioioio.com');
      expect(updated?.nodes[0].server_port).toBe(26291);
      expect(updated?.nodes[2].server).toBe('iepl02.ioioioioioio.com');
      expect(updated?.names['runtime-003']).toBe('🇦🇪|阿联酋-IEPL 02');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('bootstraps runtime entries from the cached subscription file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-runtime-cache-'));
    try {
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'state', 'sakura-outbounds.json'),
        JSON.stringify({
          outbounds: [
            {
              type: 'trojan',
              tag: 'sakura-000',
              server: 'Sclass-01.catcat321.com',
              server_port: 20140,
              password: 'pw',
              tls: { enabled: true, server_name: 'hk.catxstar.com', insecure: true },
            },
          ],
          names: { 'sakura-000': '🇭🇰|香港-IEPL 02' },
        }),
        'utf-8',
      );
      const boot = bootstrapRuntimeOutboundsFromCache(root, '2026-12-15T11:00:00Z');
      expect(boot?.added).toBe(1);
      const created = loadRuntimeOutbounds(root);
      expect(created?.nodes[0].server).toBe('iepl02.ioioioioioio.com');
      expect(bootstrapRuntimeOutboundsFromCache(root, '2026-12-15T11:05:00Z')).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
