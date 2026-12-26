import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  applyActiveRegion,
  decodeSubscriptionPayload,
  extractContentDispositionName,
  importSubscriptionUrl,
  isSupportedSubscriptionUrl,
  parseSubscriptionNodes,
  parseSubscriptionUserinfo,
  parseTrojanUri,
  updateSubscription,
} from '../src/core/subscription';
import { writeJsonAtomic } from '../src/core/atomic-fs';

describe('subscription parser and updater', () => {
  const sampleLines = [
    'trojan://pass-us@us.example.net:443?sni=us.sni.test#🇺🇸 美国 01',
    'trojan://pass-us@us.example.net:443?sni=us.sni.test#🇺🇸 美国 01 duplicate',
    'trojan://pass-jp@jp.example.net:443?sni=jp.sni.test#🇯🇵 日本原生 02',
    'trojan://pass-mult@jp2.example.net:443#🇯🇵 日本 2倍消耗',
    'trojan://pass-info@info.example.net:443#剩余流量：100GB',
  ].join('\n');

  it('validates subscription URL protocols and tolerates malformed percent escapes in nodes', () => {
    expect(isSupportedSubscriptionUrl('https://sub.example/feed')).toBe(true);
    expect(isSupportedSubscriptionUrl('http://127.0.0.1:8080/sub')).toBe(true);
    expect(isSupportedSubscriptionUrl('file:///C:/secret.txt')).toBe(false);
    expect(isSupportedSubscriptionUrl('ftp://sub.example/feed')).toBe(false);
    expect(isSupportedSubscriptionUrl('not a url')).toBe(false);

    const parsed = parseTrojanUri('trojan://pa%ss@node.example:443?sni=node.example#bad%zz', 0);
    expect(parsed.outbound.password).toBe('pa%ss');
    expect(parsed.name).toBe('bad%zz');
    expect(parsed.outbound.tls.alpn).toBeUndefined();
    expect(parsed.outbound.tls.utls).toBeUndefined();

    const withPerfParams = parseTrojanUri(
      'trojan://pw@node.example:443?sni=sni.example&alpn=h2,http/1.1&fp=chrome#US',
      1,
    );
    expect(withPerfParams.outbound.tls.alpn).toEqual(['h2', 'http/1.1']);
    expect(withPerfParams.outbound.tls.utls).toEqual({ enabled: true, fingerprint: 'chrome' });
  });

  it('decodes plain and base64 subscription payloads', () => {
    expect(decodeSubscriptionPayload(Buffer.from(sampleLines, 'utf-8'))).toContain('trojan://');
    const b64 = Buffer.from(sampleLines, 'utf-8').toString('base64');
    expect(decodeSubscriptionPayload(Buffer.from(b64, 'utf-8'))).toContain('jp.example.net');
    expect(() => decodeSubscriptionPayload(Buffer.from('not-a-valid-payload', 'utf-8'))).toThrow();
  });

  it('parses Trojan nodes, filters info & multiplier, deduplicates, and groups regions', () => {
    const parsed = parseSubscriptionNodes(sampleLines, false);
    expect(Object.keys(parsed.names)).toEqual(['sakura-000', 'sakura-001']);
    expect(parsed.regions.map((r) => r.name)).toEqual(['美国', '日本']);

    const active = applyActiveRegion(parsed.outbounds, parsed.regionGroups, '日本', 'sakura-001');
    expect(active).toBe('日本');
    const top = parsed.outbounds.find((o) => (o as { tag?: string }).tag === 'sakura') as { default?: string };
    expect(top.default).toBe('sakura-region-jp');
  });

  it('parses Subscription-Userinfo and Content-Disposition headers', () => {
    expect(parseSubscriptionUserinfo('upload=100; download=250; total=1000; expire=99999')).toEqual({
      upload: 100,
      download: 250,
      total: 1000,
      expire: 99999,
      used: 350,
    });
    expect(extractContentDispositionName("attachment; filename*=UTF-8''%E6%A8%B1%E8%8A%B1%E8%AE%A2%E9%98%85")).toBe(
      '樱花订阅',
    );
  });

  it('writes outbounds and preserves stale count on subsequent fetch failure', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-sub-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), { SubscriptionUrl: 'https://sub.test/feed' });
      const okRes = await updateSubscription(tempRoot, {
        force: true,
        fetcher: async () => ({
          body: Buffer.from(sampleLines, 'utf-8'),
          userinfo: 'upload=10; download=20; total=100',
          name: '测试订阅',
        }),
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.count).toBe(2);

      const failRes = await updateSubscription(tempRoot, {
        force: true,
        fetcher: async () => {
          throw new Error('network down');
        },
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.count).toBe(2);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('refreshes runtime entry ports, including multiplier nodes, when the subscription updates', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-sub-runtime-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), { SubscriptionUrl: 'https://sub.test/feed' });
      writeJsonAtomic(path.join(tempRoot, 'state', 'runtime-outbounds.json'), {
        updated_at: '2026-12-14T08:00:00+0800',
        region: '运行时',
        group: 'runtime',
        names: {
          'runtime-000': '🇺🇸 美国 01',
          'runtime-001': '🇯🇵 日本 2倍消耗',
          'runtime-002': '未匹配节点',
        },
        entry_meta: {
          'runtime-000': { source: 'sakura-helper-memory', verified_at: '2026-12-14T07:00:00+0800' },
        },
        nodes: [
          {
            type: 'trojan',
            tag: 'runtime-000',
            server: 'rt-us.example.net',
            server_port: 2000,
            password: 'old-us',
            tls: { enabled: true, server_name: 'old-us.sni', insecure: true },
          },
          {
            type: 'trojan',
            tag: 'runtime-001',
            server: 'rt-jp.example.net',
            server_port: 2001,
            password: 'old-mult',
            tls: { enabled: true, server_name: 'old-jp.sni', insecure: false },
          },
          {
            type: 'trojan',
            tag: 'runtime-002',
            server: 'rt-other.example.net',
            server_port: 2002,
            password: 'other',
            tls: { enabled: true, server_name: 'other.sni', insecure: false },
          },
        ],
      });

      const res = await updateSubscription(tempRoot, {
        force: true,
        fetcher: async () => ({
          body: Buffer.from(sampleLines, 'utf-8'),
          userinfo: null,
          name: '测试订阅',
        }),
      });
      expect(res.ok).toBe(true);
      expect(res.count).toBe(2);
      expect(res.runtimeSync).toEqual({
        total: 3,
        matched: 2,
        portChanged: 2,
        serverChanged: 0,
        added: 0,
        updatedAt: expect.any(String),
      });

      const raw = JSON.parse(
        fs.readFileSync(path.join(tempRoot, 'state', 'runtime-outbounds.json'), 'utf-8'),
      );
      const us = raw.nodes.find((n: { tag: string }) => n.tag === 'runtime-000');
      expect(us.server).toBe('rt-us.example.net');
      expect(us.server_port).toBe(443);
      expect(us.password).toBe('pass-us');
      expect(us.tls.server_name).toBe('us.sni.test');
      expect(us.tls.insecure).toBe(true);
      expect(us.source).toBeUndefined();
      expect(us.verified_at).toBeUndefined();
      const mult = raw.nodes.find((n: { tag: string }) => n.tag === 'runtime-001');
      expect(mult.server).toBe('rt-jp.example.net');
      expect(mult.server_port).toBe(443);
      expect(mult.password).toBe('pass-mult');
      expect(mult.tls.server_name).toBe('jp2.example.net');
      expect(raw.entry_meta['runtime-000']).toEqual({
        source: 'subscription-refresh',
        verified_at: res.runtimeSync?.updatedAt,
      });
      expect(raw.entry_meta['runtime-001']).toEqual({
        source: 'subscription-refresh',
        verified_at: res.runtimeSync?.updatedAt,
      });
      const other = raw.nodes.find((n: { tag: string }) => n.tag === 'runtime-002');
      expect(other.server_port).toBe(2002);
      expect(raw.entry_meta['runtime-002']).toBeUndefined();

      const status = JSON.parse(
        fs.readFileSync(path.join(tempRoot, 'state', 'sakura-subscription.json'), 'utf-8'),
      );
      expect(status.runtime_sync).toEqual({ matched: 2, port_changed: 2, server_changed: 0, added: 0 });
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('fetches and decompresses gzip subscription over HTTP and rejects invalid URLs', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-sub-gzip-'));
    const b64 = Buffer.from(sampleLines, 'utf-8').toString('base64');
    const gzBody = zlib.gzipSync(Buffer.from(b64, 'utf-8'));

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Subscription-Userinfo': 'upload=1000; download=2000; total=10000',
        'Content-Disposition': "attachment; filename*=UTF-8''%E5%8F%AF%E7%8B%B8%E6%B5%8B%E8%AF%95",
      });
      res.end(gzBody);
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      await expect(importSubscriptionUrl(tempRoot, 'ftp://invalid.test/sub')).rejects.toThrow();

      const res = await importSubscriptionUrl(tempRoot, `http://127.0.0.1:${port}/sub`);
      expect(res.count).toBe(2);

      const status = JSON.parse(
        fs.readFileSync(path.join(tempRoot, 'state', 'sakura-subscription.json'), 'utf-8'),
      );
      expect(status.ok).toBe(true);
      expect(status.name).toBe('可狸测试');
      expect(status.traffic.used).toBe(3000);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
