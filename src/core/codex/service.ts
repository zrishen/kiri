import process from 'node:process';
import { appendRotatingLog } from '../atomic-fs';
import { CodexRouterHandle, DEFAULT_CODEX_ROUTER_PORT, startCodexRouter } from './router';

export type { CodexRouterHandle } from './router';

export async function startCodexRouterService(options: {
  root: string;
  logPath: string;
}): Promise<CodexRouterHandle | null> {
  const rawPort = process.env.KIRI_CODEX_ROUTER_PORT;
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : NaN;
  const port = Number.isFinite(parsedPort) ? parsedPort : undefined;
  try {
    const handle = await startCodexRouter({ root: options.root, port, logPath: options.logPath });
    appendRotatingLog(options.logPath, `Codex unified router listening on 127.0.0.1:${handle.port}`);
    return handle;
  } catch (err) {
    const target = port ?? DEFAULT_CODEX_ROUTER_PORT;
    appendRotatingLog(
      options.logPath,
      `Codex unified router failed to bind 127.0.0.1:${target}: ${String(err)}`,
    );
    return null;
  }
}
