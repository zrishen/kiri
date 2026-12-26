import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { protectSecretFile, writeTextAtomic } from './atomic-fs';
import {
  VirtualLanDirectProtocol,
  VirtualLanPeer,
  VirtualLanSettings,
  VirtualLanTransport,
} from '../shared/types';

export const DEFAULT_VIRTUAL_LAN: VirtualLanSettings = {
  enabled: false,
  networkName: 'kiri-lan',
  networkSecret: '',
  hostname: '',
  ipv4: '',
  subnetCidr: '10.144.144.0/24',
  devName: 'kiri-lan',
  relayPort: 11011,
  remoteAddress: '127.0.0.1',
  remotePort: 11010,
  rpcPort: 15888,
  transport: 'vless-relay',
  directAddress: '106.52.205.122',
  directPort: 11010,
  directProtocol: 'udp',
  enableP2p: false,
};

function sanitizePort(val: unknown, fallback: number): number {
  const n = Number(val);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n;
  return fallback;
}

export function normalizeVirtualLanSettings(raw?: Partial<VirtualLanSettings> | null): VirtualLanSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  const defaultHost = os.hostname() || 'kiri-win';
  const rawTransport = (src as Record<string, unknown>).transport;
  // Backward-compatible silent fallback: legacy hysteria2/tuic configs map to direct.
  const transport: VirtualLanTransport =
    rawTransport === 'direct' || rawTransport === 'hysteria2' || rawTransport === 'tuic'
      ? 'direct'
      : 'vless-relay';
  const directProtocol: VirtualLanDirectProtocol = src.directProtocol === 'tcp' ? 'tcp' : 'udp';
  return {
    enabled: Boolean(src.enabled),
    networkName: String(src.networkName ?? DEFAULT_VIRTUAL_LAN.networkName).trim() || DEFAULT_VIRTUAL_LAN.networkName,
    networkSecret: String(src.networkSecret ?? '').trim(),
    hostname: String(src.hostname ?? '').trim() || defaultHost,
    ipv4: String(src.ipv4 ?? '').trim(),
    subnetCidr: String(src.subnetCidr ?? DEFAULT_VIRTUAL_LAN.subnetCidr).trim() || DEFAULT_VIRTUAL_LAN.subnetCidr,
    devName: String(src.devName ?? DEFAULT_VIRTUAL_LAN.devName).trim() || DEFAULT_VIRTUAL_LAN.devName,
    relayPort: sanitizePort(src.relayPort, DEFAULT_VIRTUAL_LAN.relayPort),
    remoteAddress: String(src.remoteAddress ?? DEFAULT_VIRTUAL_LAN.remoteAddress).trim() || DEFAULT_VIRTUAL_LAN.remoteAddress,
    remotePort: sanitizePort(src.remotePort, DEFAULT_VIRTUAL_LAN.remotePort),
    rpcPort: sanitizePort(src.rpcPort, DEFAULT_VIRTUAL_LAN.rpcPort),
    transport,
    directAddress:
      String(src.directAddress ?? DEFAULT_VIRTUAL_LAN.directAddress).trim() ||
      DEFAULT_VIRTUAL_LAN.directAddress,
    directPort: sanitizePort(src.directPort, DEFAULT_VIRTUAL_LAN.directPort),
    directProtocol,
    enableP2p: Boolean(src.enableP2p),
  };
}

const IPV4_OR_CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}(\/([1-9]|[12]\d|3[0-2]))?$/;
const CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}\/([1-9]|[12]\d|3[0-2])$/;
const HOSTNAME_RE =
  /^(?=.{1,253}$)([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function getSubnetPrefix(cidr: string): number | null {
  const match = CIDR_RE.exec(String(cidr || '').trim());
  return match ? Number(match[2]) : null;
}

function isValidIpv4Parts(ipWithOptionalMask: string): boolean {
  const ip = ipWithOptionalMask.split('/')[0];
  return ip.split('.').every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isValidServerAddress(address: string): boolean {
  const value = String(address || '').trim();
  if (!value || value.length > 253) return false;
  if (isIP(value)) return true;
  return HOSTNAME_RE.test(value);
}

export function virtualLanNeedsDomestic(
  lan: Pick<VirtualLanSettings, 'transport'> | null | undefined,
): boolean {
  return lan?.transport !== 'direct';
}

export function virtualLanUsesRelay(
  lan: Pick<VirtualLanSettings, 'transport'> | null | undefined,
): boolean {
  return lan?.transport !== 'direct';
}

export function virtualLanUsesP2p(
  lan: Pick<VirtualLanSettings, 'transport' | 'enableP2p'> | null | undefined,
): boolean {
  return lan?.transport === 'direct' && Boolean(lan.enableP2p);
}

export interface VirtualLanRuntimePlanInput {
  hasDomestic: boolean;
  elevated: boolean;
  coreAllowed?: boolean;
}

export interface VirtualLanRuntimePlan {
  direct: boolean;
  wantLan: boolean;
  wantEasyTier: boolean;
  wantLanRelay: boolean;
}

/**
 * Decides which Virtual LAN runtime pieces should run for the current config.
 * Both direct and vless-relay modes are decoupled from the main sing-box core:
 * direct mode only needs EasyTier itself, while vless-relay runs its own
 * dedicated lan-relay sing-box process backed by DomesticUpstream.
 */
export function planVirtualLanRuntime(
  lan: VirtualLanSettings,
  options: VirtualLanRuntimePlanInput,
): VirtualLanRuntimePlan {
  const direct = lan.transport === 'direct';
  const needsDomestic = virtualLanNeedsDomestic(lan);
  const wantLan =
    lan.enabled &&
    Boolean(lan.networkSecret) &&
    options.elevated &&
    (!needsDomestic || options.hasDomestic);
  return {
    direct,
    wantLan,
    wantEasyTier: wantLan,
    wantLanRelay: wantLan && !direct,
  };
}

export function validateVirtualLanSettings(raw: Partial<VirtualLanSettings>): VirtualLanSettings {
  const rawRecord = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawTransport = rawRecord.transport;
  if (
    rawTransport !== undefined &&
    rawTransport !== null &&
    rawTransport !== '' &&
    rawTransport !== 'vless-relay' &&
    rawTransport !== 'direct'
  ) {
    throw new Error('虚拟局域网传输模式无效（仅支持 vless-relay 或 direct）。');
  }
  const rawProtocol = rawRecord.directProtocol;
  if (
    rawProtocol !== undefined &&
    rawProtocol !== null &&
    rawProtocol !== '' &&
    rawProtocol !== 'udp' &&
    rawProtocol !== 'tcp'
  ) {
    throw new Error('虚拟局域网直连协议无效（仅支持 udp 或 tcp）。');
  }
  const cfg = normalizeVirtualLanSettings(raw);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(cfg.networkName)) {
    throw new Error('网络名称仅支持字母、数字、点、横线和下划线（1~64 位）。');
  }
  if (cfg.enabled && cfg.networkSecret.length < 6) {
    throw new Error('启用虚拟局域网时，网络密钥至少需要 6 位字符。');
  }
  if (/[\u0000-\u001f\u007f]/.test(cfg.networkSecret)) {
    throw new Error('网络密钥不能包含换行或控制字符。');
  }
  if (cfg.hostname.length > 64 || /[\u0000-\u001f\u007f]/.test(cfg.hostname)) {
    throw new Error('主机名长度不能超过 64 位，且不能包含换行或控制字符。');
  }
  if (cfg.ipv4) {
    if (!IPV4_OR_CIDR_RE.test(cfg.ipv4) || !isValidIpv4Parts(cfg.ipv4)) {
      throw new Error(`本机虚拟 IP 格式无效：${cfg.ipv4}（示例：10.144.144.2 或 10.144.144.2/24，留空则自动分配并固定）`);
    }
  }
  if (!CIDR_RE.test(cfg.subnetCidr) || !isValidIpv4Parts(cfg.subnetCidr)) {
    throw new Error(`虚拟局域网段格式无效：${cfg.subnetCidr}（示例：10.144.144.0/24）`);
  }
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(cfg.devName)) {
    throw new Error('虚拟网卡名称仅支持字母、数字、点、横线和下划线（1~32 位）。');
  }
  if (cfg.relayPort === cfg.rpcPort) {
    throw new Error('本地中转端口与 RPC 端口不能相同。');
  }
  if (!isValidServerAddress(cfg.directAddress)) {
    throw new Error(`直连服务器地址无效：${cfg.directAddress}`);
  }
  return cfg;
}

function resolveBinCandidate(root: string, fileName: string): string {
  const candidates: string[] = [path.join(root, 'bin', fileName)];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', fileName));
  }
  candidates.push(path.join(path.dirname(process.execPath), 'resources', 'bin', fileName));
  candidates.push(path.resolve(__dirname, '..', '..', 'bin', fileName));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(root, 'bin', fileName);
}

export function resolveEasyTierCoreBinary(root: string): string {
  return resolveBinCandidate(root, 'easytier-core.exe');
}

export function resolveEasyTierCliBinary(root: string): string {
  return resolveBinCandidate(root, 'easytier-cli.exe');
}

function tomlEscape(val: string): string {
  return String(val)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (ch) => {
      return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    });
}

export function buildEasyTierPeerUri(lan: VirtualLanSettings): string {
  if (lan.transport === 'direct') {
    const host =
      lan.directAddress.includes(':') && !lan.directAddress.startsWith('[')
        ? `[${lan.directAddress}]`
        : lan.directAddress;
    return `${lan.directProtocol}://${host}:${lan.directPort}`;
  }
  // vless-relay terminates at the local lan-relay inbound.
  return `tcp://127.0.0.1:${lan.relayPort}`;
}

export function buildEasyTierConfigToml(lan: VirtualLanSettings): string {
  const effectiveP2p = virtualLanUsesP2p(lan);
  // Direct mode talks to a public EasyTier server (and optionally peers);
  // bind_device bypasses Kiri's own WinTun so EasyTier packets are never
  // hijacked and double-encapsulated by sing-box TUN. vless-relay connects to
  // 127.0.0.1 loopback and must keep bind_device = false.
  const bindDevice = lan.transport === 'direct';
  const lines: string[] = [
    `instance_name = "${tomlEscape(lan.networkName)}"`,
    `hostname = "${tomlEscape(lan.hostname)}"`,
  ];
  if (lan.ipv4) {
    const prefix = getSubnetPrefix(lan.subnetCidr) ?? 24;
    const ipWithMask = lan.ipv4.includes('/') ? lan.ipv4 : `${lan.ipv4}/${prefix}`;
    lines.push(`ipv4 = "${tomlEscape(ipWithMask)}"`);
    lines.push('dhcp = false');
  } else {
    lines.push('dhcp = true');
  }
  lines.push(
    effectiveP2p ? 'listeners = ["udp://0.0.0.0:0", "tcp://0.0.0.0:0"]' : 'listeners = []',
    '',
    '[[peer]]',
    `uri = "${tomlEscape(buildEasyTierPeerUri(lan))}"`,
    '',
    '[network_identity]',
    `network_name = "${tomlEscape(lan.networkName)}"`,
    `network_secret = "${tomlEscape(lan.networkSecret)}"`,
    '',
    '[flags]',
    `dev_name = "${tomlEscape(lan.devName)}"`,
    'multi_thread = true',
    'latency_first = true',
    `bind_device = ${bindDevice ? 'true' : 'false'}`,
    ...(effectiveP2p
      ? [
          'disable_p2p = false',
          'disable_udp_hole_punching = false',
          'disable_sym_hole_punching = true',
          'disable_upnp = true',
        ]
      : [
          'disable_p2p = true',
          'disable_udp_hole_punching = true',
        ]),
    'disable_ipv6 = true',
    'private_mode = true',
    '',
  );
  return lines.join('\n');
}

export function writeEasyTierConfig(root: string, lan: VirtualLanSettings): string {
  const configPath = path.join(root, 'state', 'easytier.toml');
  writeTextAtomic(configPath, buildEasyTierConfigToml(lan));
  protectSecretFile(configPath);
  return configPath;
}

export function getEasyTierSpawnArgs(
  configPath: string,
  rpcPort: number,
  enableP2p = false,
): string[] {
  if (enableP2p) {
    return ['-r', `127.0.0.1:${rpcPort}`, '-c', configPath, '--stun-servers-v6'];
  }
  return [
    '-r',
    `127.0.0.1:${rpcPort}`,
    '-c',
    configPath,
    '--stun-servers',
    '--stun-servers-v6',
  ];
}

export function redactEasyTierLogLine(line: string): string {
  return String(line).replace(/(network_secret\s*=\s*")(?:[^"\\]|\\.)*(")/gi, '$1***$2');
}

interface RawEasyTierPeer {
  cidr?: string;
  ipv4?: string;
  hostname?: string;
  cost?: string;
  lat_ms?: string | number;
  tunnel_proto?: string;
}

export function parseEasyTierPeersJson(stdout: string): { ipv4: string | null; peers: VirtualLanPeer[] } {
  const parsed = JSON.parse(stdout) as RawEasyTierPeer[];
  if (!Array.isArray(parsed)) {
    return { ipv4: null, peers: [] };
  }
  let localIpv4: string | null = null;
  const peers: VirtualLanPeer[] = [];
  for (const item of parsed) {
    const ipv4 = String(item.ipv4 || item.cidr || '').trim();
    const hostname = String(item.hostname || '').trim();
    const cost = String(item.cost || '').trim();
    const tunnelProto = String(item.tunnel_proto || '').trim();
    let latencyMs: number | null = null;
    if (typeof item.lat_ms === 'number' && Number.isFinite(item.lat_ms)) {
      latencyMs = Math.round(item.lat_ms * 10) / 10;
    } else if (typeof item.lat_ms === 'string') {
      const n = Number.parseFloat(item.lat_ms);
      if (Number.isFinite(n)) {
        latencyMs = Math.round(n * 10) / 10;
      }
    }
    if (cost.toLowerCase() === 'local' && ipv4) {
      localIpv4 = ipv4;
    }
    peers.push({
      ipv4: ipv4 || '—',
      hostname: hostname || '未命名节点',
      cost: cost || '—',
      latencyMs,
      tunnelProto: tunnelProto && tunnelProto !== '-' ? tunnelProto : '—',
    });
  }
  return { ipv4: localIpv4, peers };
}

export function queryEasyTierPeers(
  root: string,
  rpcPort: number,
  timeoutMs = 1500,
): Promise<{ ok: boolean; ipv4: string | null; peers: VirtualLanPeer[]; error: string | null }> {
  const cli = resolveEasyTierCliBinary(root);
  if (!fs.existsSync(cli)) {
    return Promise.resolve({ ok: false, ipv4: null, peers: [], error: '未找到 easytier-cli.exe' });
  }
  return new Promise((resolve) => {
    execFile(
      cli,
      ['-p', `127.0.0.1:${rpcPort}`, '-o', 'json', 'peer'],
      { encoding: 'utf-8', windowsHide: true, timeout: timeoutMs },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({
            ok: false,
            ipv4: null,
            peers: [],
            error: err ? err.message : '无法获取节点列表',
          });
          return;
        }
        try {
          const { ipv4, peers } = parseEasyTierPeersJson(stdout);
          resolve({ ok: true, ipv4, peers, error: null });
        } catch (parseErr) {
          resolve({
            ok: false,
            ipv4: null,
            peers: [],
            error: parseErr instanceof Error ? parseErr.message : String(parseErr),
          });
        }
      },
    );
  });
}
