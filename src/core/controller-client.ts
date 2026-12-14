import http from 'node:http';
import { NODE_DELAY_PROBE_URL } from '../shared/probes';
import { NodeDelayResult, ProxyMode } from '../shared/types';

export interface ProxyInfoResponse {
  type?: string;
  now?: string;
  all?: string[];
}

export class ControllerClient {
  private readonly port: number;
  private readonly secret: string;

  constructor(port: number, secret: string) {
    this.port = port;
    this.secret = secret;
  }

  request<T = unknown>(
    method: 'GET' | 'PUT' | 'PATCH',
    urlPath: string,
    body?: unknown,
    timeoutMs = 5000,
  ): Promise<{ statusCode: number; data: T | null }> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf-8') : null;
      const headers: Record<string, string | number> = {
        Authorization: `Bearer ${this.secret}`,
      };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }

      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          path: urlPath,
          method,
          headers,
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8').trim();
            if (!raw) {
              resolve({ statusCode: res.statusCode ?? 0, data: null });
              return;
            }
            try {
              resolve({ statusCode: res.statusCode ?? 0, data: JSON.parse(raw) as T });
            } catch {
              resolve({ statusCode: res.statusCode ?? 0, data: null });
            }
          });
        },
      );

      req.on('timeout', () => req.destroy(new Error('ControllerTimeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async getProxy(tag: string, timeoutMs = 3000): Promise<ProxyInfoResponse | null> {
    const res = await this.request<ProxyInfoResponse>(
      'GET',
      `/proxies/${encodeURIComponent(tag)}`,
      undefined,
      timeoutMs,
    );
    return res.statusCode === 200 ? res.data : null;
  }

  async setSelector(groupTag: string, targetTag: string, timeoutMs = 4000): Promise<boolean> {
    const res = await this.request(
      'PUT',
      `/proxies/${encodeURIComponent(groupTag)}`,
      { name: targetTag },
      timeoutMs,
    );
    return res.statusCode >= 200 && res.statusCode < 300;
  }

  async getConfigs(timeoutMs = 3000): Promise<{ mode?: string } | null> {
    const res = await this.request<{ mode?: string }>('GET', '/configs', undefined, timeoutMs);
    return res.statusCode === 200 ? res.data : null;
  }

  async setMode(mode: ProxyMode, timeoutMs = 4000): Promise<boolean> {
    const res = await this.request('PATCH', '/configs', { mode }, timeoutMs);
    if (res.statusCode < 200 || res.statusCode >= 300) return false;
    const verify = await this.getConfigs(timeoutMs);
    return String(verify?.mode || '').toLowerCase() === mode.toLowerCase();
  }

  async probeDelay(
    tag: string,
    probeUrl = NODE_DELAY_PROBE_URL,
    timeoutMs = 5000,
  ): Promise<NodeDelayResult> {
    if (!this.secret) {
      return { tag, status: 'error', delayMs: null, hint: 'controller secret 为空' };
    }
    try {
      const qs = `url=${encodeURIComponent(probeUrl)}&timeout=${Math.max(500, Math.trunc(timeoutMs))}`;
      const res = await this.request<{ delay?: number; message?: string }>(
        'GET',
        `/proxies/${encodeURIComponent(tag)}/delay?${qs}`,
        undefined,
        timeoutMs + 3000,
      );
      if (res.statusCode === 200 && typeof res.data?.delay === 'number' && res.data.delay > 0) {
        return { tag, status: 'ok', delayMs: Math.round(res.data.delay), hint: `${Math.round(res.data.delay)} ms` };
      }
      if (res.statusCode === 504 || res.statusCode === 408) {
        return { tag, status: 'timeout', delayMs: null, hint: '节点超时' };
      }
      return {
        tag,
        status: 'error',
        delayMs: null,
        hint: `控制器返回 HTTP ${res.statusCode}`,
      };
    } catch (err) {
      const isTimeout = err instanceof Error && err.message === 'ControllerTimeout';
      return {
        tag,
        status: isTimeout ? 'timeout' : 'error',
        delayMs: null,
        hint: isTimeout ? '请求超时' : '控制器不可达',
      };
    }
  }
}
