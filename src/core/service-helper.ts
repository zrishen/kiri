import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  appendRotatingLog,
  protectSecretFile,
  readTextSafe,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-fs';
import { isProcessElevated } from './network';
import { ensureRootInitialized } from './settings';
import { ActionResponse } from '../shared/types';

export const HELPER_TASK_NAME = 'KiriHelper';
const MAX_IPC_BODY_BYTES = 512 * 1024;

export interface HelperPingResult {
  running: boolean;
  pid: number | null;
  elevated: boolean;
  root: string | null;
}

export interface HelperActionHandlers {
  start(): Promise<ActionResponse>;
  stop(): Promise<ActionResponse>;
  restart(): Promise<ActionResponse>;
  enableAutostart(): Promise<ActionResponse>;
  disableAutostart(): Promise<ActionResponse>;
  saveAndApplyRules(
    directDomains: string[],
    foreignDomains: string[],
    domesticUpstream?: Record<string, unknown>,
  ): Promise<ActionResponse>;
  setTunEnabled(enabled: boolean): Promise<ActionResponse>;
  uninstall(): Promise<ActionResponse>;
}

export interface HelperServerHandle {
  pipePath: string;
  server: http.Server;
  close(): Promise<void>;
}

export function getHelperPipePath(root: string): string {
  const normalized = path.resolve(root).toLowerCase();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\kiri-helper-${hash}`;
  }
  return path.join(os.tmpdir(), `kiri-helper-${hash}.sock`);
}

export function getHelperSecretPath(root: string): string {
  return path.join(root, 'state', 'helper-secret.txt');
}

export function readHelperSecret(root: string): string {
  return readTextSafe(getHelperSecretPath(root), '').trim();
}

export function ensureHelperSecret(root: string): string {
  ensureRootInitialized(root);
  const existing = readHelperSecret(root);
  if (existing.length >= 32) {
    return existing;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  const secretPath = getHelperSecretPath(root);
  writeTextAtomic(secretPath, `${secret}\n`);
  protectSecretFile(secretPath);
  return secret;
}

function timingSafeTokenMatch(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(actual, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readRequestJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_IPC_BODY_BYTES) {
        req.destroy();
        reject(new Error('IPC payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('IPC body must be a JSON object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    Connection: 'close',
  });
  res.end(body);
}

export async function startHelperServer(options: {
  root: string;
  handlers: HelperActionHandlers;
  allowUnprivileged?: boolean;
  onUninstallComplete?: () => void;
}): Promise<HelperServerHandle> {
  const root = path.resolve(options.root);
  if (!options.allowUnprivileged && !isProcessElevated()) {
    throw new Error('KiriHelper requires administrator privileges.');
  }
  ensureRootInitialized(root);
  const secret = ensureHelperSecret(root);
  const pipePath = getHelperPipePath(root);
  const logPath = path.join(root, 'logs', 'helper.log');
  const statePath = path.join(root, 'state', 'helper.json');

  if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
    try {
      fs.unlinkSync(pipePath);
    } catch {
      // Ignore stale socket cleanup failure
    }
  }

  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const server = http.createServer(async (req, res) => {
    const token = String(req.headers['x-kiri-token'] || '').trim();
    if (!timingSafeTokenMatch(secret, token)) {
      writeJson(res, 401, { ok: false, message: 'unauthorized' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const urlPath = (req.url || '/').split('?', 1)[0];

    if (method === 'GET' && urlPath === '/ping') {
      writeJson(res, 200, {
        ok: true,
        pid: process.pid,
        elevated: isProcessElevated(),
        root,
      });
      return;
    }

    if (method !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readRequestJson(req);
    } catch (err) {
      writeJson(res, 400, { ok: false, message: err instanceof Error ? err.message : 'bad request' });
      return;
    }

    try {
      if (urlPath === '/action/start') {
        appendRotatingLog(logPath, 'Helper IPC: start');
        const result = await serialize(() => options.handlers.start());
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/stop') {
        appendRotatingLog(logPath, 'Helper IPC: stop');
        const result = await serialize(() => options.handlers.stop());
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/restart') {
        appendRotatingLog(logPath, 'Helper IPC: restart');
        const result = await serialize(() => options.handlers.restart());
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/autostart/enable') {
        appendRotatingLog(logPath, 'Helper IPC: enableAutostart');
        const result = await serialize(() => options.handlers.enableAutostart());
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/autostart/disable') {
        appendRotatingLog(logPath, 'Helper IPC: disableAutostart');
        const result = await serialize(() => options.handlers.disableAutostart());
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/rules/save-and-apply') {
        appendRotatingLog(logPath, 'Helper IPC: saveAndApplyRules');
        const direct = Array.isArray(body.directDomains) ? body.directDomains.map(String) : [];
        const foreign = Array.isArray(body.foreignDomains) ? body.foreignDomains.map(String) : [];
        const domestic =
          body.domesticUpstream && typeof body.domesticUpstream === 'object' && !Array.isArray(body.domesticUpstream)
            ? (body.domesticUpstream as Record<string, unknown>)
            : undefined;
        const result = await serialize(() => options.handlers.saveAndApplyRules(direct, foreign, domestic));
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/tun') {
        appendRotatingLog(logPath, `Helper IPC: setTunEnabled(${Boolean(body.enabled)})`);
        const result = await serialize(() => options.handlers.setTunEnabled(Boolean(body.enabled)));
        writeJson(res, 200, result);
        return;
      }
      if (urlPath === '/action/uninstall') {
        appendRotatingLog(logPath, 'Helper IPC: uninstall');
        const result = await serialize(() => options.handlers.uninstall());
        writeJson(res, 200, result);
        if (result.ok) {
          setTimeout(() => {
            void handle.close().finally(() => {
              options.onUninstallComplete?.();
            });
          }, 150);
        }
        return;
      }

      writeJson(res, 404, { ok: false, message: 'not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendRotatingLog(logPath, `Helper IPC error (${urlPath}): ${msg}`);
      writeJson(res, 500, { ok: false, message: msg });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipePath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  writeJsonAtomic(statePath, {
    Pid: process.pid,
    Pipe: pipePath,
    StartedAt: new Date().toISOString(),
  });
  appendRotatingLog(logPath, `KiriHelper listening on ${pipePath} (PID ${process.pid}).`);

  let closed = false;
  const handle: HelperServerHandle = {
    pipePath,
    server,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
      } catch {
        // Ignore cleanup failure
      }
      if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
        try {
          fs.unlinkSync(pipePath);
        } catch {
          // Ignore
        }
      }
      appendRotatingLog(logPath, 'KiriHelper stopped.');
    },
  };

  return handle;
}

export function requestHelperIpc<T>(
  root: string,
  method: 'GET' | 'POST',
  urlPath: string,
  body?: unknown,
  timeoutMs = 120_000,
): Promise<{ status: number; data: T }> {
  const secret = readHelperSecret(root);
  if (!secret) {
    return Promise.reject(new Error('helper secret not found'));
  }
  const pipePath = getHelperPipePath(root);
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf-8') : null;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      'X-Kiri-Token': secret,
      Connection: 'close',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = payload.length;
    }

    const req = http.request(
      {
        socketPath: pipePath,
        method,
        path: urlPath,
        headers,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          try {
            const parsed = JSON.parse(text) as T;
            resolve({ status: res.statusCode ?? 0, data: parsed });
          } catch (err) {
            reject(new Error(`Invalid helper response (${res.statusCode}): ${err instanceof Error ? err.message : text}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('helper IPC timed out'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function pingHelper(root: string, timeoutMs = 600): Promise<HelperPingResult> {
  try {
    const res = await requestHelperIpc<{ ok?: boolean; pid?: number; elevated?: boolean; root?: string }>(
      root,
      'GET',
      '/ping',
      undefined,
      timeoutMs,
    );
    if (res.status === 200 && res.data?.ok) {
      return {
        running: true,
        pid: typeof res.data.pid === 'number' ? res.data.pid : null,
        elevated: Boolean(res.data.elevated),
        root: typeof res.data.root === 'string' ? res.data.root : null,
      };
    }
  } catch {
    // Helper not running or unreachable
  }
  return { running: false, pid: null, elevated: false, root: null };
}

export async function callHelperAction(
  root: string,
  actionPath: string,
  body?: unknown,
  timeoutMs = 120_000,
): Promise<ActionResponse> {
  const res = await requestHelperIpc<ActionResponse>(root, 'POST', actionPath, body ?? {}, timeoutMs);
  if (res.status !== 200) {
    return { ok: false, message: res.data?.message || `后台服务返回异常状态（HTTP ${res.status}）` };
  }
  return res.data;
}
