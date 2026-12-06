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
  parseSubscriptionNodes,
  parseSubscriptionUserinfo,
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

  it('fetches and decompresses gzip subscription over HTTP and rejects invalid URLs', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-sub-gzip-'));
    const b64 = Buffer.from(sampleLines, 'utf-8').toString('base64');
    const gzBody = zlib.gzipSync(Buffer.from(b64, 'utf-8'));

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Subscription-Userinfo': 'upload=1000; download=2000; total=10000',
        'Content-Disposition': "attachment; filename*=UTF-8''%E9%9B%BE%E5%BE%84%E6%B5%8B%E8%AF%95",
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
      expect(status.name).toBe('雾径测试');
      expect(status.traffic.used).toBe(3000);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
