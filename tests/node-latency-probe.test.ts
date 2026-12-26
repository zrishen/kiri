import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { measureWarmHttpLatency } from '../src/core/node-latency-probe';

const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function startProxy(
  onRequest: (socket: net.Socket, requestIndex: number, respond: (raw: string) => void) => void,
): Promise<number> {
  const server = net.createServer((socket) => {
    let buffer = '';
    let connectSeen = false;
    let requestIndex = 0;
    const respond = (raw: string) => {
      socket.write(raw);
    };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      while (true) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const head = buffer.slice(0, headerEnd);
        buffer = buffer.slice(headerEnd + 4);
        if (!connectSeen && head.startsWith('CONNECT ')) {
          connectSeen = true;
          socket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\n');
          continue;
        }
        if (connectSeen) {
          requestIndex += 1;
          onRequest(socket, requestIndex, respond);
        }
      }
    });
  });
  servers.push(server);
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

describe('warm node latency probe', () => {
  it('consumes the warm-up request and measures the second response', async () => {
    let requests = 0;
    const port = await startProxy((_socket, requestIndex, respond) => {
      requests = requestIndex;
      if (requestIndex === 1) {
        respond('HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
        return;
      }
      setTimeout(() => {
        respond('HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
      }, 30);
    });

    const result = await measureWarmHttpLatency(port, { timeoutMs: 2000 });

    expect(result.ok).toBe(true);
    expect(result.delayMs).not.toBeNull();
    expect(result.delayMs!).toBeGreaterThanOrEqual(20);
    expect(result.delayMs!).toBeLessThan(1000);
    expect(requests).toBe(2);
  });

  it('reports timeout when the proxy never returns a response', async () => {
    const port = await startProxy(() => {
      // Keep connection open without replying.
    });

    const result = await measureWarmHttpLatency(port, { timeoutMs: 150 });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.delayMs).toBeNull();
  });

  it('rejects a failed CONNECT handshake', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      });
    });
    servers.push(server);
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });

    const result = await measureWarmHttpLatency(port, { timeoutMs: 1000 });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBeFalsy();
    expect(result.error).toContain('407');
  });

  it('aborts an in-flight probe immediately when AbortSignal fires', async () => {
    const port = await startProxy(() => {
      // Keep connection open without replying.
    });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 40);

    const result = await measureWarmHttpLatency(port, {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBeFalsy();
    expect(elapsed).toBeLessThan(1000);
  });
});
