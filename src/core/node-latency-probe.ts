import net from 'node:net';
import { formatLocalIsoTimestamp } from './atomic-fs';
import { openIsolatedProbePool } from './isolated-probes';
import { NODE_DELAY_PROBE_TIMEOUT_MS, NODE_DELAY_PROBE_URL } from '../shared/probes';
import { NodeDelayResult } from '../shared/types';

export interface WarmHttpLatencyResult {
  ok: boolean;
  delayMs: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  error?: string;
}

export interface WarmHttpLatencyOptions {
  host?: string;
  port?: number;
  path?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function parseStatusLine(head: string): number | null {
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(head.split('\r\n')[0] || '');
  return match ? Number(match[1]) : null;
}

function waitAbortableMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Measure request latency through a local mixed proxy using the same
 * "second request on a warm connection" approach as mihomo unified-delay.
 * The first HEAD request warms the tunnel; the second request is measured
 * after the target connection is already established.
 */
export function measureWarmHttpLatency(
  proxyPort: number,
  options: WarmHttpLatencyOptions = {},
): Promise<WarmHttpLatencyResult> {
  const signal = options.signal;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, delayMs: null, aborted: true, error: '已取消' });
  }

  let probeUrl: URL;
  try {
    probeUrl = new URL(NODE_DELAY_PROBE_URL);
  } catch {
    return Promise.resolve({ ok: false, delayMs: null, error: '无效的延迟探测地址' });
  }
  const host = options.host ?? probeUrl.hostname;
  const port = options.port ?? (probeUrl.port ? Number(probeUrl.port) : 80);
  const urlPath = options.path ?? (probeUrl.pathname || '/');
  const timeoutMs = Math.max(500, options.timeoutMs ?? NODE_DELAY_PROBE_TIMEOUT_MS);

  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort });
    let stage: 'connect' | 'first' | 'second' | 'done' = 'connect';
    let buffer = Buffer.alloc(0);
    let secondStartNs = 0n;
    let settled = false;

    const onAbort = () => {
      finish({ ok: false, delayMs: null, aborted: true, error: '已取消' });
    };

    const finish = (result: WarmHttpLatencyResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        socket.destroy();
      } catch {
        // Ignore
      }
      resolve(result);
    };

    const fail = (error: string, timedOut = false) =>
      finish({ ok: false, delayMs: null, timedOut, error });

    const timer = setTimeout(() => {
      fail(`延迟探测超时（${stage}）`, true);
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    socket.once('error', (err) => {
      fail(err.message || '延迟探测连接失败');
    });
    socket.once('close', () => {
      if (!settled && stage !== 'done') {
        fail(`延迟探测连接被关闭（${stage}）`);
      }
    });
    socket.once('connect', () => {
      stage = 'connect';
      socket.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`,
      );
    });

    socket.on('data', (chunk) => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const head = buffer.slice(0, headerEnd).toString('latin1');
        const rest = buffer.slice(headerEnd + 4);
        const status = parseStatusLine(head);

        if (stage === 'connect') {
          if (status !== 200) {
            fail(`代理 CONNECT 失败（HTTP ${status ?? '无效响应'}）`);
            return;
          }
          stage = 'first';
          buffer = Buffer.alloc(0);
          socket.write(
            `HEAD ${urlPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: keep-alive\r\nProxy-Connection: keep-alive\r\n\r\n`,
          );
          if (rest.length > 0) {
            // Response bytes arrived together with the CONNECT reply; process them next tick.
            buffer = Buffer.concat([buffer, rest]);
          }
          continue;
        }

        if (stage === 'first') {
          if (!status) {
            fail('首轮延迟探测响应无效');
            return;
          }
          stage = 'second';
          buffer = rest;
          secondStartNs = process.hrtime.bigint();
          socket.write(
            `HEAD ${urlPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: keep-alive\r\nProxy-Connection: keep-alive\r\n\r\n`,
          );
          continue;
        }

        if (stage === 'second') {
          if (!status) {
            fail('延迟探测响应无效');
            return;
          }
          const elapsed = Number(process.hrtime.bigint() - secondStartNs) / 1e6;
          stage = 'done';
          finish({ ok: true, delayMs: Math.max(1, Math.round(elapsed)) });
          return;
        }

        return;
      }
    });
  });
}

export interface ProbeNodeDelaysOptions {
  timeoutMs?: number;
  concurrency?: number;
  signal?: AbortSignal;
}

async function measureWithRetry(
  proxyPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WarmHttpLatencyResult> {
  if (signal?.aborted) {
    return { ok: false, delayMs: null, aborted: true, error: '已取消' };
  }
  const first = await measureWarmHttpLatency(proxyPort, { timeoutMs, signal });
  if (first.ok || first.aborted || signal?.aborted) return first;
  await waitAbortableMs(120, signal);
  if (signal?.aborted) {
    return { ok: false, delayMs: null, aborted: true, error: '已取消' };
  }
  const retryTimeout = first.timedOut ? Math.min(timeoutMs, 5000) : timeoutMs;
  return measureWarmHttpLatency(proxyPort, { timeoutMs: retryTimeout, signal });
}

export async function probeWarmNodeDelays(
  root: string,
  tags: string[],
  options: ProbeNodeDelaysOptions = {},
): Promise<Record<string, NodeDelayResult>> {
  const unique = Array.from(new Set(tags.map((tag) => String(tag || '').trim()).filter(Boolean)));
  const results: Record<string, NodeDelayResult> = {};
  if (unique.length === 0 || options.signal?.aborted) return results;

  const timeoutMs = Math.max(1000, options.timeoutMs ?? NODE_DELAY_PROBE_TIMEOUT_MS);
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 8));
  const pool = await openIsolatedProbePool(root, unique, options.signal);
  try {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (cursor < unique.length && !options.signal?.aborted) {
        const tag = unique[cursor];
        cursor += 1;
        const proxyPort = pool.ports[tag];
        if (!proxyPort) {
          results[tag] = { tag, status: 'error', delayMs: null, hint: '未找到可用探测端口' };
          continue;
        }
        const measured = await measureWithRetry(proxyPort, timeoutMs, options.signal);
        if (measured.aborted || options.signal?.aborted) {
          break;
        }
        if (measured.ok && measured.delayMs !== null) {
          results[tag] = {
            tag,
            status: 'ok',
            delayMs: measured.delayMs,
            hint: `${measured.delayMs} ms`,
            timestamp: formatLocalIsoTimestamp(),
          };
        } else if (measured.timedOut) {
          results[tag] = { tag, status: 'timeout', delayMs: null, hint: '节点超时' };
        } else {
          results[tag] = {
            tag,
            status: 'error',
            delayMs: null,
            hint: measured.error || '节点不可用',
          };
        }
      }
    });
    await Promise.all(workers);
  } finally {
    pool.close();
  }
  return results;
}
