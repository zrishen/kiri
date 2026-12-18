import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { appendRotatingLog, readTextSafe } from '../atomic-fs';

const CODEX_PREFIX = '/codex';
export const DEFAULT_CODEX_ROUTER_PORT = 18799;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const UPSTREAM_IDLE_MS = 180_000;

const REQUEST_HOP_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
  'x-unified-codex-key',
]);

const RESPONSE_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const OFFICIAL_ONLY_HEADERS = new Set(['chatgpt-account-id', 'openai-beta']);

export interface CodexUpstream {
  protocol: 'http' | 'https';
  host: string;
  port?: number;
  basePath: string;
}

export interface CodexRouterOptions {
  root: string;
  port?: number;
  codexHome?: string;
  gatewayKey?: string;
  qianjiToken?: string;
  official?: CodexUpstream;
  qianji?: CodexUpstream;
  logPath?: string;
}

export interface CodexRouterHandle {
  port: number;
  close(): Promise<void>;
}

interface RouterContext {
  gatewayKey: string;
  qianjiToken: string;
  official: CodexUpstream;
  qianji: CodexUpstream;
  logPath: string;
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf-8');
  const b = Buffer.from(right, 'utf-8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function replyJson(
  res: http.ServerResponse,
  status: number,
  message: string,
  closeConnection = false,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify({ error: { message } });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...(closeConnection ? { connection: 'close' } : {}),
  });
  res.end(payload);
}

export function decodeBody(body: Buffer, encoding: string, maxOutputLength = MAX_BODY_BYTES): Buffer {
  const normalized = encoding.trim().toLowerCase();
  if (!normalized || normalized === 'identity') return body;
  const options = { maxOutputLength };
  if (normalized === 'gzip' || normalized === 'x-gzip') return zlib.gunzipSync(body, options);
  if (normalized === 'deflate') return zlib.inflateSync(body, options);
  if (normalized === 'br') return zlib.brotliDecompressSync(body, options);
  if (normalized === 'zstd') {
    const decompress = (
      zlib as unknown as {
        zstdDecompressSync?: (input: Buffer, opts?: { maxOutputLength?: number }) => Buffer;
      }
    ).zstdDecompressSync;
    if (!decompress) throw new Error('zstd not supported');
    return decompress(body, options);
  }
  throw new Error(`unsupported content encoding: ${normalized}`);
}

function isBodyTooLargeError(err: unknown): boolean {
  if (!err) return false;
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException).code;
  return (
    message === 'body too large' ||
    code === 'ERR_BUFFER_TOO_LARGE' ||
    /larger than|exceeds? the maximum|too large/i.test(message)
  );
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error, destroyRequest = true) => {
      if (settled) return;
      settled = true;
      if (destroyRequest) req.destroy();
      reject(err);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        // Keep the socket alive long enough to send a real 413 response.
        fail(new Error('body too large'), false);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    req.on('aborted', () => fail(new Error('client aborted')));
  });
}

function isOfficialReasoningItem(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const value = item as Record<string, unknown>;
  return (
    value.type === 'reasoning' &&
    typeof value.encrypted_content === 'string' &&
    value.encrypted_content.startsWith('gAAAA') &&
    typeof value.id === 'string' &&
    value.id.startsWith('rs_')
  );
}

function sanitizeThirdPartyPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(payload.input)) {
    payload.input = payload.input.filter((item) => !isOfficialReasoningItem(item));
  }
  return payload;
}

function buildUpstreamHeaders(
  req: http.IncomingMessage,
  route: 'official' | 'qianji',
  ctx: RouterContext,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (REQUEST_HOP_HEADERS.has(lower)) continue;
    if (route === 'qianji') {
      if (
        lower === 'authorization' ||
        lower === 'content-encoding' ||
        lower === 'cookie' ||
        lower === 'origin' ||
        lower === 'referer' ||
        lower.startsWith('chatgpt-') ||
        lower.startsWith('x-openai-') ||
        lower.startsWith('proxy-') ||
        lower.startsWith('x-forwarded-') ||
        OFFICIAL_ONLY_HEADERS.has(lower)
      ) {
        continue;
      }
    }
    headers[key] = value;
  }
  if (route === 'qianji') {
    headers.authorization = `Bearer ${ctx.qianjiToken}`;
    headers['x-openai-actor-authorization'] = 'qianji';
  }
  return headers;
}

function loadGatewayKey(codexHome: string, root: string): string {
  const envText = readTextSafe(path.join(codexHome, '.env'), '');
  const match = envText.match(/^\s*UNIFIED_CODEX_GATEWAY_KEY\s*=\s*(.+?)\s*$/m);
  if (match) return match[1].replace(/^["']|["']$/g, '').trim();
  return readTextSafe(path.join(root, 'state', 'codex-router-secret.txt'), '').trim();
}

function loadQianjiToken(codexHome: string): string {
  const text = readTextSafe(path.join(codexHome, 'config.toml'), '');
  let inProvider = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inProvider = trimmed === '[model_providers.custom]';
      continue;
    }
    if (!inProvider) continue;
    const match = trimmed.match(/^experimental_bearer_token\s*=\s*"((?:[^"\\]|\\.)*)"/);
    if (match) return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return '';
}

async function handleCodexRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouterContext,
): Promise<void> {
  const started = Date.now();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    replyJson(res, 400, 'bad request');
    return;
  }

  const pathname = parsedUrl.pathname;
  if (pathname !== CODEX_PREFIX && !pathname.startsWith(`${CODEX_PREFIX}/`)) {
    replyJson(res, 404, 'not found');
    return;
  }

  const providedKey = headerValue(req.headers['x-unified-codex-key']);
  if (!ctx.gatewayKey || !providedKey || !safeEqual(providedKey, ctx.gatewayKey)) {
    req.resume();
    replyJson(res, 401, 'invalid unified codex key');
    return;
  }

  let model = '';
  let route: 'official' | 'qianji' = 'official';
  let forwardBody: Buffer;

  const isInference = req.method === 'POST' && pathname === `${CODEX_PREFIX}/responses`;
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    req.resume();
    replyJson(res, 413, 'request body too large', true);
    res.once('finish', () => req.destroy());
    return;
  }
  try {
    const body = await readRequestBody(req, MAX_BODY_BYTES);
    if (isInference) {
      const contentEncoding = headerValue(req.headers['content-encoding']);
      const decoded = decodeBody(body, contentEncoding);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(decoded.toString('utf-8')) as Record<string, unknown>;
      } catch {
        replyJson(res, 400, 'invalid request body');
        return;
      }
      model = typeof payload.model === 'string' ? payload.model : '';
      route = model.includes('/') ? 'qianji' : 'official';
      forwardBody = route === 'qianji' ? Buffer.from(JSON.stringify(sanitizeThirdPartyPayload(payload)), 'utf-8') : body;
    } else {
      forwardBody = body;
    }
  } catch (err) {
    if (isBodyTooLargeError(err)) {
      req.resume();
      replyJson(res, 413, 'request body too large', true);
      res.once('finish', () => req.destroy());
    } else {
      replyJson(res, 400, 'invalid request body');
    }
    return;
  }

  const authorization = headerValue(req.headers.authorization);
  if (route === 'official' && !authorization.toLowerCase().startsWith('bearer ')) {
    replyJson(res, 401, 'ChatGPT sign-in is required for official endpoints');
    return;
  }
  if (route === 'qianji' && !ctx.qianjiToken) {
    replyJson(res, 502, 'qianji credential unavailable');
    return;
  }

  const upstream = route === 'qianji' ? ctx.qianji : ctx.official;
  const transport = upstream.protocol === 'https' ? https : http;
  const suffix = pathname.slice(CODEX_PREFIX.length);
  const targetPath = `${upstream.basePath}${suffix}${parsedUrl.search}`;
  const headers = buildUpstreamHeaders(req, route, ctx);
  headers['content-length'] = String(forwardBody.length);

  let status: number | null = null;
  let bytes = 0;
  let logged = false;
  const finish = (error?: string) => {
    if (logged) return;
    logged = true;
    appendRotatingLog(
      ctx.logPath,
      JSON.stringify({
        at: new Date().toISOString(),
        scope: 'codex-router',
        model,
        route,
        method: req.method,
        path: pathname,
        status,
        bytes,
        ms: Date.now() - started,
        error,
      }),
    );
  };

  let upstreamReq: http.ClientRequest;
  try {
    upstreamReq = transport.request(
      {
        host: upstream.host,
        port: upstream.port ?? (upstream.protocol === 'https' ? 443 : 80),
        method: req.method,
        path: targetPath,
        headers,
        timeout: UPSTREAM_IDLE_MS,
      },
      (upstreamRes) => {
        status = upstreamRes.statusCode ?? 502;
        const responseHeaders: http.OutgoingHttpHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue;
          if (RESPONSE_HOP_HEADERS.has(key.toLowerCase())) continue;
          responseHeaders[key] = value;
        }
        res.writeHead(status, responseHeaders);
        upstreamRes.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        upstreamRes.on('end', () => finish());
        upstreamRes.on('error', (err) => {
          res.destroy();
          finish(err instanceof Error ? err.name : 'UpstreamError');
        });
        upstreamRes.pipe(res);
      },
    );
  } catch (err) {
    replyJson(res, 502, 'selected upstream route unavailable');
    finish(err instanceof Error ? err.name : 'Error');
    return;
  }

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('upstream timeout'));
  });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      replyJson(res, 502, 'selected upstream route unavailable');
    } else {
      res.destroy();
    }
    finish(err instanceof Error ? err.name : 'Error');
  });
  req.on('aborted', () => {
    upstreamReq.destroy();
  });

  if (forwardBody.length > 0) {
    upstreamReq.write(forwardBody);
  }
  upstreamReq.end();
}

export function startCodexRouter(options: CodexRouterOptions): Promise<CodexRouterHandle> {
  const codexHome = options.codexHome ?? path.join(os.homedir(), '.codex');
  const ctx: RouterContext = {
    gatewayKey: options.gatewayKey ?? loadGatewayKey(codexHome, options.root),
    qianjiToken: options.qianjiToken ?? loadQianjiToken(codexHome),
    official:
      options.official ?? { protocol: 'https', host: 'chatgpt.com', basePath: '/backend-api/codex' },
    qianji:
      options.qianji ?? { protocol: 'https', host: 'dygpt.duoyioa.com', basePath: '/qianji/v1' },
    logPath: options.logPath ?? path.join(options.root, 'logs', 'gateway.log'),
  };

  const server = http.createServer((req, res) => {
    void handleCodexRequest(req, res, ctx);
  });
  server.requestTimeout = 0;

  return new Promise<CodexRouterHandle>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : (options.port ?? DEFAULT_CODEX_ROUTER_PORT);
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(options.port ?? DEFAULT_CODEX_ROUTER_PORT, '127.0.0.1');
  });
}
