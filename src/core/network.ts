import { execFile, execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';

let cachedElevation: boolean | null = null;

export function isProcessElevated(): boolean {
  if (cachedElevation !== null) {
    return cachedElevation;
  }
  if (process.platform !== 'win32') {
    cachedElevation = process.getuid ? process.getuid() === 0 : false;
    return cachedElevation;
  }
  try {
    const res = spawnSync('net.exe', ['session'], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    if (res.status === 0) {
      cachedElevation = true;
      return cachedElevation;
    }
  } catch {
    // Fall back to the process token integrity level below.
  }
  // `net session` fails when the Server (LanmanServer) service is disabled,
  // even for elevated processes. Check the token integrity level instead.
  try {
    const res = spawnSync('whoami.exe', ['/groups'], { encoding: 'utf-8', windowsHide: true, timeout: 3000 });
    const output = `${res.stdout || ''}`;
    cachedElevation = /S-1-16-(12288|16384)/i.test(output);
  } catch {
    cachedElevation = false;
  }
  return cachedElevation;
}

function runPowerShellJson<T>(script: string, fallback: T, timeoutMs = 6000): T {
  if (process.platform !== 'win32') {
    return fallback;
  }
  try {
    const full = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ${script}`;
    const encoded = Buffer.from(full, 'utf16le').toString('base64');
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: timeoutMs },
    ).trim();
    if (!stdout) return fallback;
    return JSON.parse(stdout) as T;
  } catch {
    return fallback;
  }
}

function runPowerShellJsonAsync<T>(script: string, fallback: T, timeoutMs = 6000): Promise<T> {
  if (process.platform !== 'win32') {
    return Promise.resolve(fallback);
  }
  const full = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ${script}`;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf-8', windowsHide: true, timeout: timeoutMs },
      (err, stdout) => {
        if (err) {
          resolve(fallback);
          return;
        }
        const trimmed = String(stdout || '').trim();
        if (!trimmed) {
          resolve(fallback);
          return;
        }
        try {
          resolve(JSON.parse(trimmed) as T);
        } catch {
          resolve(fallback);
        }
      },
    );
  });
}

export interface AdapterInfo {
  Name: string;
  InterfaceDescription: string;
  Status: string;
  ifIndex: number;
}

const OTHER_TUN_DESC_REGEX = /sing-tun|Meta Tunnel|Mihomo|Clash/i;
const OTHER_TUN_NAMES = new Set(['tun0', 'meta']);
const OTHER_TUN_NAME_REGEX = /^(tun0|meta|sing-tun|mihomo|clash)$/i;

export function listUpAdapters(): AdapterInfo[] {
  const raw = runPowerShellJson<AdapterInfo | AdapterInfo[]>(
    "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | Select-Object Name, InterfaceDescription, Status, ifIndex | ConvertTo-Json -Compress",
    [],
  );
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

export async function listUpAdaptersAsync(): Promise<AdapterInfo[]> {
  const raw = await runPowerShellJsonAsync<AdapterInfo | AdapterInfo[]>(
    "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | Select-Object Name, InterfaceDescription, Status, ifIndex | ConvertTo-Json -Compress",
    [],
  );
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

export function detectConflictingTunsFast(ownTunName: string): string[] {
  const ownLower = String(ownTunName || 'tun').toLowerCase();
  const conflicts: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs || addrs.length === 0) continue;
    const lower = name.toLowerCase();
    if (lower === ownLower) continue;
    if (OTHER_TUN_NAMES.has(lower) || OTHER_TUN_NAME_REGEX.test(name)) {
      conflicts.push(name);
    }
  }
  return conflicts;
}

let cachedAdapterConflicts: string[] = [];
let adapterCacheAt = 0;
let adapterProbeInFlight: Promise<string[]> | null = null;

async function refreshAdapterConflictsAsync(ownTunName: string): Promise<string[]> {
  if (adapterProbeInFlight) return adapterProbeInFlight;
  const ownLower = String(ownTunName || 'tun').toLowerCase();
  adapterProbeInFlight = listUpAdaptersAsync()
    .then((adapters) => {
      const found: string[] = [];
      for (const adapter of adapters) {
        const name = String(adapter.Name || '');
        const desc = String(adapter.InterfaceDescription || '');
        if (name.toLowerCase() === ownLower) continue;
        if (OTHER_TUN_NAMES.has(name.toLowerCase()) || OTHER_TUN_DESC_REGEX.test(desc)) {
          found.push(name);
        }
      }
      cachedAdapterConflicts = found;
      adapterCacheAt = Date.now();
      return found;
    })
    .finally(() => {
      adapterProbeInFlight = null;
    });
  return adapterProbeInFlight;
}

export async function detectConflictingTunsAsync(
  ownTunName: string,
  options: { waitForDeepProbe?: boolean } = {},
): Promise<string[]> {
  const fast = detectConflictingTunsFast(ownTunName);
  const now = Date.now();
  const stale = now - adapterCacheAt > 30_000;

  if (options.waitForDeepProbe) {
    const deep = await refreshAdapterConflictsAsync(ownTunName);
    return Array.from(new Set([...fast, ...deep]));
  }

  if (stale && !adapterProbeInFlight) {
    void refreshAdapterConflictsAsync(ownTunName);
  }
  return Array.from(new Set([...fast, ...cachedAdapterConflicts]));
}

export function detectConflictingTuns(ownTunName: string): string[] {
  const adapters = listUpAdapters();
  const ownLower = String(ownTunName || 'tun').toLowerCase();
  const conflicts: string[] = [];

  for (const adapter of adapters) {
    const name = String(adapter.Name || '');
    const desc = String(adapter.InterfaceDescription || '');
    if (name.toLowerCase() === ownLower) continue;
    if (OTHER_TUN_NAMES.has(name.toLowerCase()) || OTHER_TUN_DESC_REGEX.test(desc)) {
      conflicts.push(name);
    }
  }
  return conflicts;
}

export function isOwnTunUp(ownTunName: string): boolean {
  const ownLower = String(ownTunName || 'tun').toLowerCase();
  // Fast check via os.networkInterfaces() first
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (name.toLowerCase() === ownLower && addrs && addrs.length > 0) {
      return true;
    }
  }
  return false;
}

export function isPhysicalAdapterUp(adapterName: string): boolean {
  if (!adapterName) return false;
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (name.toLowerCase() === adapterName.toLowerCase() && addrs && addrs.some((a) => !a.internal)) {
      return true;
    }
  }
  const up = listUpAdapters();
  return up.some((a) => String(a.Name).toLowerCase() === adapterName.toLowerCase());
}

export async function isPhysicalAdapterUpAsync(adapterName: string): Promise<boolean> {
  if (!adapterName) return false;
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (name.toLowerCase() === adapterName.toLowerCase() && addrs && addrs.some((a) => !a.internal)) {
      return true;
    }
  }
  const up = await listUpAdaptersAsync();
  return up.some((a) => String(a.Name).toLowerCase() === adapterName.toLowerCase());
}

function isExcludedPhysicalInterfaceName(name: string, ownTunNameLower: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === ownTunNameLower ||
    OTHER_TUN_NAMES.has(lower) ||
    OTHER_TUN_NAME_REGEX.test(name) ||
    /zerotier|vethernet|loopback|vmware|virtualbox|kiri-lan|easytier|sing-tun|mihomo|clash|wintun/i.test(name)
  );
}

function detectDefaultPhysicalInterfaceFast(ownTunName: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('route.exe', ['print', '-4'], {
      windowsHide: true,
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const text = out.toString('latin1');
    const aliasByIp = new Map<string, string>();
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      for (const addr of addrs ?? []) {
        if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
          aliasByIp.set(addr.address, name);
        }
      }
    }
    const ownLower = ownTunName.toLowerCase();
    const candidates: Array<{ name: string; metric: number }> = [];
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)\s*$/.exec(
        line,
      );
      if (!match) continue;
      const name = aliasByIp.get(match[2]);
      if (!name || isExcludedPhysicalInterfaceName(name, ownLower)) continue;
      candidates.push({ name, metric: Number(match[3]) });
    }
    candidates.sort((a, b) => a.metric - b.metric);
    return candidates[0]?.name ?? null;
  } catch {
    return null;
  }
}

const defaultInterfaceCache = new Map<string, { name: string; at: number }>();
const DEFAULT_INTERFACE_CACHE_TTL_MS = 30_000;

export function detectDefaultPhysicalInterface(ownTunName = 'tun'): string {
  const ownLower = ownTunName.toLowerCase();
  const escapedOwnTunName = String(ownTunName || 'tun').replace(/'/g, "''");
  const now = Date.now();
  const cached = defaultInterfaceCache.get(ownLower);
  if (cached && now - cached.at < DEFAULT_INTERFACE_CACHE_TTL_MS) {
    const interfaces = os.networkInterfaces();
    if (Object.keys(interfaces).some((name) => name.toLowerCase() === cached.name.toLowerCase())) {
      return cached.name;
    }
  }

  const fast = detectDefaultPhysicalInterfaceFast(ownTunName);
  if (fast) {
    defaultInterfaceCache.set(ownLower, { name: fast, at: Date.now() });
    return fast;
  }

  const result = runPowerShellJson<{ Name?: string } | null>(
    `$routes = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric, InterfaceMetric
     foreach ($r in $routes) {
       $a = Get-NetAdapter -InterfaceIndex $r.InterfaceIndex -ErrorAction SilentlyContinue
       if ($a -and $a.Status -eq 'Up' -and $a.Name -notin @('${escapedOwnTunName}', 'tun0', 'Meta', 'kiri-lan') -and $a.InterfaceDescription -notmatch '(?i)sing-tun|Meta Tunnel|Mihomo|Clash|TAP-Windows|ZeroTier|Wintun') {
         @{ Name = $a.Name } | ConvertTo-Json -Compress
         break
       }
     }`,
    null,
  );
  if (result?.Name && !isExcludedPhysicalInterfaceName(result.Name, ownLower)) {
    defaultInterfaceCache.set(ownLower, { name: result.Name, at: Date.now() });
    return result.Name;
  }
  // Fallback to os.networkInterfaces
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (
      !isExcludedPhysicalInterfaceName(name, ownLower) &&
      addrs?.some((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    ) {
      defaultInterfaceCache.set(ownLower, { name, at: Date.now() });
      return name;
    }
  }
  return '';
}

export function getPhysicalIpv4Address(interfaceName: string): string {
  if (!interfaceName) {
    throw new Error('PhysicalInterface is not configured.');
  }
  const interfaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (name.toLowerCase() === interfaceName.toLowerCase() && addrs) {
      const ipv4 = addrs.find((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'));
      if (ipv4) return ipv4.address;
    }
  }
  const res = runPowerShellJson<{ IPAddress?: string } | null>(
    `$ip = Get-NetIPAddress -InterfaceAlias '${interfaceName.replace(/'/g, "''")}' -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.AddressState -eq 'Preferred' } | Select-Object -First 1; if ($ip) { @{ IPAddress = $ip.IPAddress } | ConvertTo-Json -Compress }`,
    null,
  );
  if (res?.IPAddress) return res.IPAddress;
  throw new Error(`Could not resolve IPv4 address for physical interface: ${interfaceName}`);
}

export function getAdapterDnsServers(interfaceName: string): string[] {
  if (!interfaceName || process.platform !== 'win32') return [];
  try {
    const out = execFileSync('netsh.exe', ['interface', 'ipv4', 'show', 'dnsservers', `name=${interfaceName}`], {
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const ips = out.toString('latin1').match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];
    const unique = Array.from(
      new Set(ips.filter((ip) => !ip.startsWith('127.') && ip !== '0.0.0.0')),
    );
    return unique;
  } catch {
    return [];
  }
}

export function flushSystemDnsCache(): void {
  if (process.platform !== 'win32') return;
  try {
    spawnSync('ipconfig.exe', ['/flushdns'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
  } catch {
    // Non-fatal
  }
}

export function flushSystemDnsCacheAsync(): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve();
  return new Promise((resolve) => {
    try {
      execFile('ipconfig.exe', ['/flushdns'], { windowsHide: true, timeout: 5000 }, () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

export function wintunGuidForDeviceName(name: string): string {
  const hash = crypto.createHash('md5').update('wintun').update(name).digest();
  const d1 = hash.readUInt32LE(0).toString(16).toUpperCase().padStart(8, '0');
  const d2 = hash.readUInt16LE(4).toString(16).toUpperCase().padStart(4, '0');
  const d3 = hash.readUInt16LE(6).toString(16).toUpperCase().padStart(4, '0');
  const d4 = hash.subarray(8, 10).toString('hex').toUpperCase();
  const d5 = hash.subarray(10, 16).toString('hex').toUpperCase();
  return `${d1}-${d2}-${d3}-${d4}-${d5}`;
}

export interface StaleWintunResult {
  state: 'absent' | 'present' | 'removed' | 'failed' | 'skipped';
  message?: string;
}

/**
 * Remove a leftover Wintun PnP device record for the given interface name.
 *
 * When a TUN core is force-killed, Windows may keep the device record as a
 * non-present "phantom". The next adapter creation then fails with
 * "already exists" while opening it fails with "element not found", which
 * makes sing-box wait for its 20s start timeout before giving up. The record
 * is only removed when it is not present (i.e. no live adapter uses it).
 */
function removeStaleWintunDeviceViaPowerShell(tunName: string): StaleWintunResult {
  const instanceId = `SWD\\WINTUN\\{${wintunGuidForDeviceName(tunName)}}`;
  const escaped = instanceId.replace(/'/g, "''");
  const result = runPowerShellJson<{ state?: string; message?: string }>(
    `$id = '${escaped}'
     $dev = Get-PnpDevice -InstanceId $id -ErrorAction SilentlyContinue
     if (-not $dev) { @{ state = 'absent' } | ConvertTo-Json -Compress; exit 0 }
     if ($dev.Present) { @{ state = 'present' } | ConvertTo-Json -Compress; exit 0 }
     $out = (& pnputil.exe /remove-device $id 2>&1 | Out-String).Trim()
     if ($LASTEXITCODE -eq 0) {
       @{ state = 'removed' } | ConvertTo-Json -Compress
     } else {
       @{ state = 'failed'; message = $out } | ConvertTo-Json -Compress
     }`,
    {},
    10000,
  );
  const state = String(result.state || '');
  if (state === 'absent' || state === 'present' || state === 'removed' || state === 'failed') {
    return { state, message: result.message };
  }
  return { state: 'failed', message: 'Unexpected PnP query result.' };
}

export function removeStaleWintunDevice(tunName: string): StaleWintunResult {
  const name = String(tunName || '').trim();
  if (process.platform !== 'win32' || !name) {
    return { state: 'skipped' };
  }
  const liveAliases = Object.keys(os.networkInterfaces()).map((key) => key.toLowerCase());
  if (liveAliases.includes(name.toLowerCase())) {
    return { state: 'present' };
  }
  const instanceId = `SWD\\WINTUN\\{${wintunGuidForDeviceName(name)}}`;
  let listing = '';
  try {
    listing = execFileSync('pnputil.exe', ['/enum-devices', '/class', 'Net'], {
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('latin1');
  } catch {
    return removeStaleWintunDeviceViaPowerShell(name);
  }
  if (!listing.toLowerCase().includes(instanceId.toLowerCase())) {
    return { state: 'absent' };
  }
  try {
    execFileSync('pnputil.exe', ['/remove-device', instanceId], {
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { state: 'removed' };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
    const stdout = e.stdout === undefined ? '' : Buffer.from(e.stdout as Buffer).toString('latin1');
    const stderr = e.stderr === undefined ? '' : Buffer.from(e.stderr as Buffer).toString('latin1');
    const detail = `${stdout}${stderr}`.trim();
    return { state: 'failed', message: detail || e.message || 'pnputil remove failed' };
  }
}

export function probeTcpPort(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}
