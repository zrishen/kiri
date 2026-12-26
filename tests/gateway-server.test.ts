import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyPrefix, GatewayServerHandle, startGatewayServer } from '../src/core/gateway-server';
import { writeJsonAtomic } from '../src/core/atomic-fs';

function httpRequest(
  port: number,
  method: string,
  urlPath: string,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('gateway-server', () => {
  let tempRoot: string;
  let mockProxy: net.Server;
  let mockProxyPort: number;
  let gw: GatewayServerHandle;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-gw-test-'));
    writeJsonAtomic(path.join(tempRoot, 'state', 'mode.json'), { mode: 'Rule', node: 'sakura-001' });
    writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-selection.json'), {
      tag: 'sakura-001',
      region: '日本',
      score: 0.88,
      secret_field_ignored: 'nope',
    });

    mockProxy = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      let tunneled = false;
      sock.on('data', (chunk) => {
        if (tunneled) {
          sock.write(chunk);
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        if (buf[0] === 0x05) {
          sock.end(Buffer.from([0x05, 0x00]));
          return;
        }
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const firstLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
        if (firstLine.startsWith('CONNECT ')) {
          tunneled = true;
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const rest = buf.subarray(sep + 4);
          if (rest.length > 0) sock.write(rest);
        } else {
          const body = Buffer.from(firstLine, 'utf-8');
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n` + firstLine,
          );
        }
      });
    });

    await new Promise<void>((resolve) => {
      mockProxy.listen(0, '127.0.0.1', () => {
        mockProxyPort = (mockProxy.address() as net.AddressInfo).port;
        resolve();
      });
    });

    gw = await startGatewayServer({ root: tempRoot, listenPort: 0, mixedPort: mockProxyPort });
  });

  afterAll(async () => {
    await gw.close();
    await new Promise<void>((r) => mockProxy.close(() => r()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('classifies SOCKS5, CONNECT, HTTP proxy, local and invalid prefixes', () => {
    expect(classifyPrefix(Buffer.from([0x05, 0x01, 0x00]))).toBe('proxy');
    expect(classifyPrefix(Buffer.from('CONNECT example.test:443 HTTP/1.1\r\n'))).toBe('proxy');
    expect(classifyPrefix(Buffer.from('GET http://example.test/a HTTP/1.1\r\n'))).toBe('proxy');
    expect(classifyPrefix(Buffer.from('GET /__health HTTP/1.1\r\n'))).toBe('local');
    expect(classifyPrefix(Buffer.from('GET\r\n'))).toBe('invalid');
    expect(classifyPrefix(Buffer.from('GET /'))).toBeNull();
  });

  it('serves /__health, /__status, 404, and rejects POST with 405', async () => {
    const h = await httpRequest(gw.port, 'GET', '/__health');
    expect(h.status).toBe(200);
    expect(JSON.parse(h.body)).toMatchObject({ ok: true, service: 'kiri', port: gw.port });

    const st = await httpRequest(gw.port, 'GET', '/__status');
    expect(st.status).toBe(200);
    const parsed = JSON.parse(st.body);
    expect(parsed.mode).toBe('Rule');
    expect(parsed.sakura_route).toEqual({ tag: 'sakura-001', region: '日本', score: 0.88 });
    expect(parsed.sakura_route.secret_field_ignored).toBeUndefined();

    expect((await httpRequest(gw.port, 'GET', '/missing')).status).toBe(404);
    expect((await httpRequest(gw.port, 'POST', '/__status', '{}')).status).toBe(405);
  });

  it('forwards absolute HTTP proxy requests and fragmented CONNECT opaque bytes', async () => {
    const fwd = await httpRequest(gw.port, 'GET', 'http://example.test/a?b=2');
    expect(fwd.status).toBe(200);
    expect(fwd.body).toBe('GET http://example.test/a?b=2 HTTP/1.1');

    const echoed = await new Promise<Buffer>((resolve, reject) => {
      const c = net.connect(gw.port, '127.0.0.1');
      c.once('error', reject);
      c.once('connect', () => {
        c.write('CON');
        setTimeout(() => c.write('NECT example.test:443 HTTP/1.1\r\nHost: example.test\r\n\r\n'), 20);
      });
      let established = false;
      const payload = Buffer.from([0x16, 0x03, 0x01, 0x00, 0xff, 0x42]);
      c.on('data', (chunk) => {
        if (!established && chunk.toString('latin1').includes('200 Connection Established')) {
          established = true;
          c.write(payload);
        } else if (established) {
          c.destroy();
          resolve(chunk);
        }
      });
    });
    expect(echoed.equals(Buffer.from([0x16, 0x03, 0x01, 0x00, 0xff, 0x42]))).toBe(true);
  });

  it('preserves back-to-back client frames sent while loopback upstream is connecting', async () => {
    const payload = Buffer.from('pipelined-body-chunk-1234567890');
    const echoed = await new Promise<Buffer>((resolve, reject) => {
      const c = net.connect(gw.port, '127.0.0.1');
      c.once('error', reject);
      c.once('connect', () => {
        // Send CONNECT line and immediately follow with a second write on the
        // next microtask so it arrives before or right as upstream connects.
        c.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test\r\n\r\n');
        queueMicrotask(() => {
          if (!c.destroyed) c.write(payload);
        });
      });
      let buf = Buffer.alloc(0);
      c.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const sep = buf.indexOf('\r\n\r\n');
        if (sep >= 0 && buf.length >= sep + 4 + payload.length) {
          c.destroy();
          resolve(buf.subarray(sep + 4, sep + 4 + payload.length));
        }
      });
    });
    expect(echoed.equals(payload)).toBe(true);
  });

  it('relays SOCKS5 handshakes transparently on the same port', async () => {
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const c = net.connect(gw.port, '127.0.0.1');
      c.once('error', reject);
      c.once('connect', () => c.write(Buffer.from([0x05, 0x01, 0x00])));
      c.once('data', (d) => {
        c.destroy();
        resolve(d);
      });
    });
    expect(reply.equals(Buffer.from([0x05, 0x00]))).toBe(true);
  });

  it('handles HEAD requests, malformed input (400), and oversized headers (413)', async () => {
    const headHealth = await httpRequest(gw.port, 'HEAD', '/__health');
    expect(headHealth.status).toBe(200);
    expect(headHealth.body).toBe('');

    const badReq = await new Promise<string>((resolve, reject) => {
      const c = net.connect(gw.port, '127.0.0.1');
      const chunks: Buffer[] = [];
      c.once('error', reject);
      c.once('connect', () => c.write('GARBAGE_LINE\r\n'));
      c.on('data', (d) => chunks.push(d));
      c.once('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    });
    expect(badReq).toContain('400 Bad Request');

    const tooLarge = await new Promise<string>((resolve, reject) => {
      const c = net.connect(gw.port, '127.0.0.1');
      const chunks: Buffer[] = [];
      c.once('error', reject);
      c.once('connect', () => {
        c.write('GET /__health HTTP/1.1\r\n');
        c.write(`X-Pad: ${'A'.repeat(70_000)}\r\n`);
      });
      c.on('data', (d) => chunks.push(d));
      c.once('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    });
    expect(tooLarge).toContain('413 Payload Too Large');

    const tooLargeComplete = await new Promise<string>((resolve, reject) => {
      const c = net.connect(gw.port, '127.0.0.1');
      const chunks: Buffer[] = [];
      c.once('error', reject);
      c.once('connect', () => {
        c.write(`GET /__health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Pad: ${'A'.repeat(70_000)}\r\n\r\n`);
      });
      c.on('data', (d) => chunks.push(d));
      c.once('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
      c.once('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
    });
    expect(tooLargeComplete).toContain('413 Payload Too Large');
  });

  it('returns 502 Bad Gateway when mixed upstream port is closed', async () => {
    // Acquire an ephemeral port and close it immediately to guarantee refusal
    const probeServer = net.createServer();
    await new Promise<void>((r) => probeServer.listen(0, '127.0.0.1', () => r()));
    const closedPort = (probeServer.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probeServer.close(() => r()));

    const downGw = await startGatewayServer({ root: tempRoot, listenPort: 0, mixedPort: closedPort });
    try {
      const res = await httpRequest(downGw.port, 'GET', 'http://example.test/fail');
      expect(res.status).toBe(502);
    } finally {
      await downGw.close();
    }
  });
});
