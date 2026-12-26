import net from 'node:net';
import path from 'node:path';
import { readJsonSafe } from './atomic-fs';

export type TrafficKind = 'proxy' | 'local' | 'invalid' | null;

export function classifyPrefix(prefix: Buffer): TrafficKind {
  if (prefix.length === 0) return null;
  if (prefix[0] === 0x05) {
    return 'proxy';
  }
  const newlineIdx = prefix.indexOf(0x0a);
  if (newlineIdx < 0) {
    return prefix.length >= 8192 ? 'invalid' : null;
  }
  const firstLine = prefix.subarray(0, newlineIdx).toString('latin1').replace(/\r$/, '');
  const parts = firstLine.split(' ');
  if (parts.length !== 3) {
    return 'invalid';
  }
  const [method, rawTarget] = parts;
  if (method === 'CONNECT') {
    return 'proxy';
  }
  const lowerTarget = rawTarget.toLowerCase();
  if (lowerTarget.startsWith('http://') || lowerTarget.startsWith('https://')) {
    return 'proxy';
  }
  return rawTarget.startsWith('/') ? 'local' : 'invalid';
}

function readStatusSummary(root: string, fileName: string): Record<string, unknown> {
  const value = readJsonSafe<Record<string, unknown> | null>(path.join(root, 'state', fileName), null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const allowedKeys = [
    'ready',
    'degraded',
    'active_tag',
    'tag',
    'candidate_tag',
    'region',
    'score',
    'health',
    'next_scan_epoch',
    'applied',
    'last_probe_at',
    'observed_epoch',
  ];
  const out: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (key in value) {
      out[key] = value[key];
    }
  }
  return out;
}

function sendHttpJson(socket: net.Socket, status: number, statusText: string, bodyObj: unknown, headOnly = false): void {
  const payload = Buffer.from(JSON.stringify(bodyObj), 'utf-8');
  const header =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    `Server: kiri/1\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Content-Length: ${payload.length}\r\n` +
    `Connection: close\r\n\r\n`;
  if (headOnly) {
    socket.end(header, 'utf-8');
  } else {
    socket.write(header, 'utf-8');
    socket.end(payload);
  }
}

function handleLocalHttpRequest(client: net.Socket, initialBuffer: Buffer, root: string, publicPort: number): void {
  let buffer = initialBuffer;

  const tryProcess = () => {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    const altEnd = headerEnd < 0 ? buffer.indexOf('\n\n') : headerEnd;
    if (altEnd < 0) {
      if (buffer.length > 65536) {
        sendHttpJson(client, 413, 'Payload Too Large', { error: 'headers too large' });
        return true;
      }
      return false;
    }
    if (altEnd > 65536) {
      sendHttpJson(client, 413, 'Payload Too Large', { error: 'headers too large' });
      return true;
    }

    const headerText = buffer.subarray(0, altEnd).toString('latin1');
    const firstLine = headerText.split(/\r?\n/, 1)[0];
    const parts = firstLine.split(' ');
    if (parts.length !== 3) {
      sendHttpJson(client, 400, 'Bad Request', { error: 'bad request' });
      return true;
    }
    const [method, rawPath] = parts;
    if (method !== 'GET' && method !== 'HEAD') {
      sendHttpJson(client, 405, 'Method Not Allowed', { error: 'method not allowed' });
      return true;
    }
    const cleanPath = rawPath.split('?', 1)[0];
    const isHead = method === 'HEAD';

    if (cleanPath === '/__health') {
      sendHttpJson(client, 200, 'OK', { ok: true, service: 'kiri', port: publicPort }, isHead);
      return true;
    }
    if (cleanPath === '/__status') {
      const state = readJsonSafe<Record<string, unknown>>(path.join(root, 'state', 'mode.json'), {
        mode: 'starting',
      });
      sendHttpJson(
        client,
        200,
        'OK',
        {
          service: 'kiri',
          ...state,
          sakura_route: readStatusSummary(root, 'sakura-selection.json'),
        },
        isHead,
      );
      return true;
    }

    sendHttpJson(client, 404, 'Not Found', { error: 'not found' }, isHead);
    return true;
  };

  if (tryProcess()) return;

  const onData = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (tryProcess()) {
      client.off('data', onData);
    }
  };
  client.on('data', onData);
}

function relayToMixedInbound(client: net.Socket, initialBuffer: Buffer, mixedPort: number): void {
  const upstream = net.connect({ host: '127.0.0.1', port: mixedPort, family: 4 });
  upstream.setNoDelay(true);
  upstream.setKeepAlive(true, 30_000);
  client.setKeepAlive(true, 30_000);
  upstream.setTimeout(600_000);
  client.setTimeout(600_000);

  let connected = false;
  upstream.once('connect', () => {
    connected = true;
    if (initialBuffer.length > 0) {
      upstream.write(initialBuffer);
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });

  const cleanup = () => {
    client.destroy();
    upstream.destroy();
  };

  upstream.once('timeout', cleanup);
  client.once('timeout', cleanup);
  upstream.once('error', () => {
    if (!connected && !client.destroyed) {
      client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    } else {
      client.destroy();
    }
  });
  client.once('error', () => upstream.destroy());
  client.once('close', () => {
    if (!upstream.destroyed) upstream.destroy();
  });
  upstream.once('close', () => {
    if (!client.destroyed) client.destroy();
  });
}

export interface GatewayServerHandle {
  server: net.Server;
  port: number;
  close(): Promise<void>;
}

export function startGatewayServer(options: {
  root: string;
  listenPort: number;
  mixedPort: number;
  host?: string;
}): Promise<GatewayServerHandle> {
  const host = options.host ?? '127.0.0.1';

  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      client.setNoDelay(true);
      client.setTimeout(10_000);

      let prefix = Buffer.alloc(0);
      let classified = false;

      const onInitialData = (chunk: Buffer) => {
        if (classified) return;
        prefix = Buffer.concat([prefix, chunk]);
        const kind = classifyPrefix(prefix);
        if (kind === null) {
          return;
        }
        classified = true;
        client.off('data', onInitialData);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : options.listenPort;

        if (kind === 'proxy') {
          // Pause the client until the loopback upstream connects so pipelined
          // bytes arriving in the gap are buffered instead of dropped.
          client.pause();
          relayToMixedInbound(client, prefix, options.mixedPort);
        } else if (kind === 'local') {
          handleLocalHttpRequest(client, prefix, options.root, boundPort);
        } else {
          client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        }
      };

      client.on('data', onInitialData);
      client.once('timeout', () => {
        if (!classified) client.destroy();
      });
      client.once('error', () => client.destroy());
    });

    server.once('error', reject);
    server.listen(options.listenPort, host, () => {
      server.off('error', reject);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : options.listenPort;
      resolve({
        server,
        port: actualPort,
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}
