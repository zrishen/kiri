import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodexRouterHandle, decodeBody, startCodexRouter } from '../../src/core/codex/router';

interface CapturedRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function startMockServer(): Promise<{ server: http.Server; port: number; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      const payload = JSON.stringify({ ok: true, upstream: req.url });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (typeof address !== 'object' || !address) {
        reject(new Error('mock listen failed'));
        return;
      }
      resolve({ server, port: address.port, requests });
    });
  });
}

function clientRequest(
  port: number,
  method: string,
  urlPath: string,
  options: { body?: Buffer | string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers: options.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf-8') }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      const body = typeof options.body === 'string' ? Buffer.from(options.body, 'utf-8') : options.body;
      req.setHeader('content-length', String(body.length));
      req.write(body);
    }
    req.end();
  });
}

describe('codex-router', () => {
  let tempRoot: string;
  let official: Awaited<ReturnType<typeof startMockServer>>;
  let qianji: Awaited<ReturnType<typeof startMockServer>>;
  let router: CodexRouterHandle;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-codex-router-'));
    official = await startMockServer();
    qianji = await startMockServer();
    router = await startCodexRouter({
      root: tempRoot,
      port: 0,
      gatewayKey: 'test-gateway-key',
      qianjiToken: 'qianji-test-token',
      logPath: path.join(tempRoot, 'logs', 'codex-router.log'),
      official: { protocol: 'http', host: '127.0.0.1', port: official.port, basePath: '/backend-api/codex' },
      qianji: { protocol: 'http', host: '127.0.0.1', port: qianji.port, basePath: '/qianji/v1' },
    });
  });

  afterAll(async () => {
    await router.close();
    await new Promise<void>((resolve) => official.server.close(() => resolve()));
    await new Promise<void>((resolve) => qianji.server.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('forwards official models to the official upstream with the login header intact', async () => {
    const body = JSON.stringify({ model: 'gpt-6-luna', input: 'hi', stream: false });
    const res = await clientRequest(router.port, 'POST', '/codex/responses?trace=1', {
      body,
      headers: {
        'x-unified-codex-key': 'test-gateway-key',
        authorization: 'Bearer official-login-token',
        'content-type': 'application/json',
      },
    });
    expect(res.status).toBe(200);
    const captured = official.requests.at(-1);
    expect(captured?.url).toBe('/backend-api/codex/responses?trace=1');
    expect(captured?.method).toBe('POST');
    expect(captured?.headers.authorization).toBe('Bearer official-login-token');
    expect(captured?.headers['x-unified-codex-key']).toBeUndefined();
    expect(captured?.body.toString('utf-8')).toBe(body);
  });

  it('routes namespaced models to qianji and replaces credentials', async () => {
    const input = [
      {
        type: 'reasoning',
        id: 'rs_123',
        encrypted_content: `gAAAA${'a'.repeat(160)}`,
      },
      { type: 'message', role: 'user', content: 'hello' },
    ];
    const res = await clientRequest(router.port, 'POST', '/codex/responses', {
      body: JSON.stringify({ model: 'ds/deepseek-v4.1-flash', input, stream: false }),
      headers: {
        'x-unified-codex-key': 'test-gateway-key',
        authorization: 'Bearer official-login-token',
        'chatgpt-account-id': 'account-secret',
        'x-openai-client-secret': 'should-not-leak',
        cookie: '__Secure-next-auth.session-token=secret-cookie',
        origin: 'https://chatgpt.com',
        'content-type': 'application/json',
      },
    });
    expect(res.status).toBe(200);
    const captured = qianji.requests.at(-1);
    expect(captured?.url).toBe('/qianji/v1/responses');
    expect(captured?.headers.authorization).toBe('Bearer qianji-test-token');
    expect(captured?.headers['x-openai-actor-authorization']).toBe('qianji');
    expect(captured?.headers['chatgpt-account-id']).toBeUndefined();
    expect(captured?.headers['x-openai-client-secret']).toBeUndefined();
    expect(captured?.headers.cookie).toBeUndefined();
    expect(captured?.headers.origin).toBeUndefined();
    const forwarded = JSON.parse(captured?.body.toString('utf-8') ?? '{}');
    expect(forwarded.model).toBe('ds/deepseek-v4.1-flash');
    expect(forwarded.input).toEqual([{ type: 'message', role: 'user', content: 'hello' }]);
  });

  it('caps decompressed request bodies to prevent compression bombs', () => {
    const compressed = zlib.gzipSync(Buffer.alloc(4096, 0x61));
    expect(() => decodeBody(compressed, 'gzip', 128)).toThrow();
    expect(decodeBody(compressed, 'gzip', 8192).length).toBe(4096);
  });

  it('rejects oversized declared request bodies with 413', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: router.port,
          method: 'POST',
          path: '/codex/responses',
          headers: {
            'x-unified-codex-key': 'test-gateway-key',
            authorization: 'Bearer official-login-token',
            'content-type': 'application/json',
            'content-length': String(128 * 1024 * 1024 + 1),
          },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(413);
  });

  it('decodes compressed request bodies before routing', async () => {
    const body = zlib.gzipSync(JSON.stringify({ model: 'openai/gpt-6-luna', input: 'zip' }));
    const res = await clientRequest(router.port, 'POST', '/codex/responses', {
      body,
      headers: {
        'x-unified-codex-key': 'test-gateway-key',
        authorization: 'Bearer official-login-token',
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
    });
    expect(res.status).toBe(200);
    const captured = qianji.requests.at(-1);
    expect(captured?.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(captured?.body.toString('utf-8') ?? '{}').model).toBe('openai/gpt-6-luna');
  });

  it('passes auxiliary endpoints through the official route', async () => {
    const res = await clientRequest(router.port, 'GET', '/codex/models', {
      headers: { 'x-unified-codex-key': 'test-gateway-key', authorization: 'Bearer official-login-token' },
    });
    expect(res.status).toBe(200);
    expect(official.requests.at(-1)?.url).toBe('/backend-api/codex/models');
  });

  it('rejects missing or invalid keys and unknown paths', async () => {
    const noKey = await clientRequest(router.port, 'POST', '/codex/responses', {
      body: JSON.stringify({ model: 'gpt-6-luna' }),
    });
    expect(noKey.status).toBe(401);

    const badKey = await clientRequest(router.port, 'POST', '/codex/responses', {
      body: JSON.stringify({ model: 'gpt-6-luna' }),
      headers: { 'x-unified-codex-key': 'wrong-key' },
    });
    expect(badKey.status).toBe(401);

    const unknown = await clientRequest(router.port, 'GET', '/other', {
      headers: { 'x-unified-codex-key': 'test-gateway-key' },
    });
    expect(unknown.status).toBe(404);
  });

  it('requires OpenAI login for official routes but not for qianji routes', async () => {
    const officialNoAuth = await clientRequest(router.port, 'POST', '/codex/responses', {
      body: JSON.stringify({ model: 'gpt-6-luna', input: 'hi' }),
      headers: { 'x-unified-codex-key': 'test-gateway-key' },
    });
    expect(officialNoAuth.status).toBe(401);

    const qianjiNoAuth = await clientRequest(router.port, 'POST', '/codex/responses', {
      body: JSON.stringify({ model: 'ds/deepseek-v4.1-flash', input: 'hi' }),
      headers: { 'x-unified-codex-key': 'test-gateway-key' },
    });
    expect(qianjiNoAuth.status).toBe(200);
  });
});
