import path from 'node:path';
import { appendRotatingLog } from './atomic-fs';
import { CodexRouterHandle, startCodexRouterService } from './codex/service';
import { GatewayServerHandle, startGatewayServer } from './gateway-server';
import { LatencySelector } from './latency-selector';
import { loadSettings, resolveDataRoot } from './settings';
import { StatusMonitor } from './status-monitor';

function parseArgValue(argv: string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return null;
}

export async function runGatewayWorker(options: {
  root: string;
  port?: number;
  mixedPort?: number;
  disableSelector?: boolean;
}): Promise<{ stop(): Promise<void>; port: number }> {
  const settings = loadSettings(options.root, false);
  const listenPort = options.port ?? settings.PublicPort;
  const mixedPort = options.mixedPort ?? settings.MixedPort;
  const logPath = path.join(options.root, 'logs', 'gateway.log');

  const monitor = new StatusMonitor(options.root, settings);
  monitor.start(1500);

  let selector: LatencySelector | null = null;
  if (!options.disableSelector) {
    selector = new LatencySelector(options.root, settings);
    selector.start();
  }

  let serverHandle: GatewayServerHandle;
  try {
    serverHandle = await startGatewayServer({
      root: options.root,
      listenPort,
      mixedPort,
    });
  } catch (err) {
    monitor.stop();
    selector?.stop();
    appendRotatingLog(logPath, `Gateway failed to bind 127.0.0.1:${listenPort}: ${String(err)}`);
    throw err;
  }

  appendRotatingLog(logPath, `Kiri local HTTP/SOCKS gateway listening on 127.0.0.1:${serverHandle.port}`);

  const codexRouter: CodexRouterHandle | null = await startCodexRouterService({
    root: options.root,
    logPath,
  });

  const stop = async () => {
    monitor.stop();
    selector?.stop();
    await codexRouter?.close();
    await serverHandle.close();
  };

  return { stop, port: serverHandle.port };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const root = resolveDataRoot(parseArgValue(argv, '--root'));
  const portRaw = parseArgValue(argv, '--port');
  const mixedRaw = parseArgValue(argv, '--mixed-port');
  const port = portRaw ? Number.parseInt(portRaw, 10) : undefined;
  const mixedPort = mixedRaw ? Number.parseInt(mixedRaw, 10) : undefined;
  const disableSelector = argv.includes('--no-selector');

  runGatewayWorker({ root, port, mixedPort, disableSelector })
    .then(({ stop }) => {
      const shutdown = () => {
        void stop().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
