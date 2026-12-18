import { execFile } from 'node:child_process';

const INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const DEFAULT_PROXY_OVERRIDE =
  'localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>';

export interface SystemProxyStatus {
  enabled: boolean;
  ownedByKiri: boolean;
  server: string | null;
}

export function isProxyServerOwnedByKiri(server: string | null, publicPort: number): boolean {
  if (!server) return false;
  const expected = `127.0.0.1:${publicPort}`;
  const lower = server.trim().toLowerCase();
  if (lower === expected || lower === `http://${expected}` || lower === `localhost:${publicPort}`) {
    return true;
  }
  // Handle per-protocol format like "http=127.0.0.1:8799;https=127.0.0.1:8799"
  const parts = lower.split(';').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 0 && parts.every((p) => {
    const val = p.includes('=') ? p.slice(p.indexOf('=') + 1).trim() : p;
    return val === expected || val === `localhost:${publicPort}`;
  })) {
    return true;
  }
  return false;
}

export function parseWindowsRegProxyOutput(stdout: string, publicPort: number): SystemProxyStatus {
  let enabled = false;
  let server: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const enableMatch = line.match(/^ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    if (enableMatch) {
      enabled = Number.parseInt(enableMatch[1], 16) !== 0;
      continue;
    }
    const serverMatch = line.match(/^ProxyServer\s+REG_SZ\s+(.+)$/i);
    if (serverMatch) {
      const val = serverMatch[1].trim();
      server = val || null;
    }
  }

  return {
    enabled,
    ownedByKiri: enabled && isProxyServerOwnedByKiri(server, publicPort),
    server,
  };
}

export function getWindowsSystemProxyAsync(publicPort: number): Promise<SystemProxyStatus> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ enabled: false, ownedByKiri: false, server: null });
  }
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', INTERNET_SETTINGS_KEY],
      { encoding: 'utf-8', windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ enabled: false, ownedByKiri: false, server: null });
          return;
        }
        resolve(parseWindowsRegProxyOutput(stdout, publicPort));
      },
    );
  });
}

function execFilePromise(file: string, args: string[], timeout = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function notifyWinInetSettingsChanged(): Promise<void> {
  if (process.platform !== 'win32') return;
  const script = `
    $ProgressPreference = 'SilentlyContinue'
    $sig = '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int lpdwBufferLength);'
    $t = Add-Type -MemberDefinition $sig -Name 'KiriWinInet' -Namespace 'KiriNative' -PassThru
    [void]$t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
    [void]$t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
  `;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    await execFilePromise(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      6000,
    );
  } catch {
    // Non-fatal; registry values are already updated
  }
}

export function chooseProxyOverride(existing: string | null | undefined): string {
  const trimmed = String(existing ?? '').trim();
  // Never discard an existing bypass list owned by the user or another proxy tool.
  return trimmed || DEFAULT_PROXY_OVERRIDE;
}

function queryProxyOverride(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', INTERNET_SETTINGS_KEY, '/v', 'ProxyOverride'],
      { encoding: 'utf-8', windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        const match = /ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(stdout);
        resolve(match ? match[1].trim() : null);
      },
    );
  });
}

export async function enableWindowsSystemProxy(publicPort: number): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('Windows 系统代理仅支持 Windows 平台。');
  }
  const serverVal = `127.0.0.1:${publicPort}`;
  const existingOverride = await queryProxyOverride();
  await execFilePromise('reg.exe', ['add', INTERNET_SETTINGS_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', serverVal, '/f']);
  await execFilePromise('reg.exe', ['add', INTERNET_SETTINGS_KEY, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', chooseProxyOverride(existingOverride), '/f']);
  await execFilePromise('reg.exe', ['add', INTERNET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f']);
  await notifyWinInetSettingsChanged();
}

export async function disableWindowsSystemProxy(
  publicPort: number,
  onlyIfOwnedByKiri = true,
): Promise<{ changed: boolean; skippedForeign: boolean }> {
  if (process.platform !== 'win32') {
    return { changed: false, skippedForeign: false };
  }
  const current = await getWindowsSystemProxyAsync(publicPort);
  if (!current.enabled) {
    return { changed: false, skippedForeign: false };
  }
  if (onlyIfOwnedByKiri && !current.ownedByKiri) {
    return { changed: false, skippedForeign: true };
  }
  await execFilePromise('reg.exe', ['add', INTERNET_SETTINGS_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f']);
  await notifyWinInetSettingsChanged();
  return { changed: true, skippedForeign: false };
}
