import { describe, expect, it } from 'vitest';
import {
  loadRuntimeOutbounds,
  mergeRuntimeOutbounds,
  RUNTIME_GROUP_TAG,
  RUNTIME_REGION_CODE,
  RUNTIME_REGION_NAME,
  RuntimeOutboundsPayload,
  runtimeOutboundsPath,
} from '../src/core/runtime-outbounds';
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
});
