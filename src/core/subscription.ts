import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import { URL } from 'node:url';
import { formatLocalIsoTimestamp, protectSecretFile, readJsonSafe, writeJsonAtomic } from './atomic-fs';
import { loadSettings, updateLocalSettings } from './settings';
import {
  RuntimeSubscriptionSyncResult,
  syncRuntimeOutboundsFromSubscription,
} from './runtime-outbounds';
import { RegionSummary } from '../shared/types';

export const MAX_SUBSCRIPTION_BODY = 8 * 1024 * 1024;

const REGION_ALIASES: Array<[string, string]> = [
  ['印度尼西亚', '印度尼西亚'],
  ['澳大利亚', '澳洲'],
  ['尼日利亚', '尼日利亚'],
  ['马来西亚', '马来西亚'],
  ['中国香港', '香港'],
  ['中国台湾', '台湾'],
  ['香港家宽', '香港'],
  ['台湾家宽', '台湾'],
  ['日本原生', '日本'],
  ['日本星链家宽', '日本'],
  ['韩国家宽', '韩国'],
  ['越南家宽', '越南'],
  ['美国', '美国'],
  ['香港', '香港'],
  ['台湾', '台湾'],
  ['日本', '日本'],
  ['新加坡', '新加坡'],
  ['韩国', '韩国'],
  ['英国', '英国'],
  ['法国', '法国'],
  ['德国', '德国'],
  ['加拿大', '加拿大'],
  ['澳洲', '澳洲'],
  ['越南', '越南'],
  ['泰国', '泰国'],
  ['印度', '印度'],
  ['菲律宾', '菲律宾'],
  ['土耳其', '土耳其'],
  ['阿联酋', '阿联酋'],
  ['挪威', '挪威'],
  ['意大利', '意大利'],
  ['乌克兰', '乌克兰'],
  ['阿根廷', '阿根廷'],
  ['巴西', '巴西'],
  ['澳门', '澳门'],
];

export const REGION_CODES: Record<string, string> = {
  美国: 'us', 香港: 'hk', 台湾: 'tw', 日本: 'jp', 新加坡: 'sg',
  韩国: 'kr', 英国: 'uk', 法国: 'fr', 德国: 'de', 加拿大: 'ca',
  澳洲: 'au', 越南: 'vn', 泰国: 'th', 马来西亚: 'my', 印度: 'in',
  印度尼西亚: 'id', 菲律宾: 'ph', 土耳其: 'tr', 阿联酋: 'ae',
  挪威: 'no', 意大利: 'it', 乌克兰: 'ua', 阿根廷: 'ar', 巴西: 'br',
  澳门: 'mo', 尼日利亚: 'ng', 其他: 'other',
};

const REGION_FLAGS: Record<string, string> = {
  美国: '🇺🇸', 香港: '🇭🇰', 台湾: '🇹🇼', 日本: '🇯🇵',
  新加坡: '🇸🇬', 韩国: '🇰🇷', 英国: '🇬🇧', 法国: '🇫🇷',
  德国: '🇩🇪', 加拿大: '🇨🇦', 澳洲: '🇦🇺',
  越南: '🇻🇳', 泰国: '🇹🇭', 马来西亚: '🇲🇾', 印度: '🇮🇳',
  印度尼西亚: '🇮🇩', 菲律宾: '🇵🇭', 土耳其: '🇹🇷', 阿联酋: '🇦🇪',
  挪威: '🇳🇴', 意大利: '🇮🇹', 乌克兰: '🇺🇦', 阿根廷: '🇦🇷',
  巴西: '🇧🇷', 澳门: '🇲🇴', 尼日利亚: '🇳🇬',
};

const INFO_NODE_REGEX = /(剩余流量|剩余|到期|过期|重置流量|官网|客服|订阅)/;

export interface SubscriptionTraffic {
  upload?: number;
  download?: number;
  total?: number;
  expire?: number;
  used?: number;
}

export interface TrojanOutbound {
  type: 'trojan';
  tag?: string;
  server: string;
  server_port: number;
  password: string;
  domain_resolver: string;
  bind_interface?: string;
  tls: {
    enabled: boolean;
    server_name: string;
    insecure: boolean;
    alpn?: string[];
    utls?: {
      enabled: boolean;
      fingerprint: string;
    };
  };
}

export interface SelectorOutbound {
  type: 'selector' | 'urltest';
  tag: string;
  outbounds: string[];
  default?: string;
  url?: string;
  interval?: string;
  tolerance?: number;
  interrupt_exist_connections: boolean;
}

export type AnyOutbound = TrojanOutbound | SelectorOutbound | Record<string, unknown>;

export interface OutboundsPayload {
  version: number;
  updated_at: string;
  count: number;
  entries: number;
  outbounds: AnyOutbound[];
  names: Record<string, string>;
  regions: RegionSummary[];
  region_groups: Record<string, RegionSummary>;
  active_region: string;
  endpoint_selection?: Record<string, unknown>;
}

export function extractContentDispositionName(header?: string | null): string | null {
  if (!header) return null;
  const starMatch = header.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
  let decoded = '';
  if (starMatch) {
    const raw = starMatch[2].trim().replace(/^"|"$/g, '');
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
  } else {
    const basicMatch = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
    if (!basicMatch) return null;
    const raw = (basicMatch[1] || basicMatch[2] || '').trim().replace(/^"|"$/g, '');
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
  }
  const clean = Array.from(decoded)
    .filter((ch) => ch >= ' ' && ch !== '\x7f')
    .join('')
    .trim();
  return clean ? clean.slice(0, 80) : null;
}

export function parseSubscriptionUserinfo(value?: string | null): SubscriptionTraffic | null {
  if (!value) return null;
  const result: SubscriptionTraffic = {};
  for (const part of String(value).split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx < 0) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (key !== 'upload' && key !== 'download' && key !== 'total' && key !== 'expire') continue;
    const num = Number.parseInt(rawVal, 10);
    if (Number.isFinite(num) && num >= 0) {
      result[key] = num;
    }
  }
  if (result.upload === undefined && result.download === undefined && result.total === undefined) {
    return null;
  }
  if (result.upload !== undefined || result.download !== undefined) {
    result.used = (result.upload ?? 0) + (result.download ?? 0);
  }
  return result;
}

export function decodeSubscriptionPayload(body: Buffer): string {
  const text = body.toString('utf-8').replace(/^\uFEFF/, '');
  if (text.includes('://')) {
    return text;
  }
  let compact = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!compact) {
    throw new Error('subscription payload is empty');
  }
  compact += '='.repeat((4 - (compact.length % 4)) % 4);
  const decoded = Buffer.from(compact, 'base64').toString('utf-8');
  if (!decoded.includes('://')) {
    throw new Error('subscription is neither a node list nor a base64 node list');
  }
  return decoded;
}

export function detectNodeRegion(name: string): string {
  const sortedAliases = [...REGION_ALIASES].sort((a, b) => b[0].length - a[0].length);
  for (const [alias, region] of sortedAliases) {
    if (name.includes(alias)) return region;
  }
  for (const [region, flag] of Object.entries(REGION_FLAGS)) {
    if (name.includes(flag)) return region;
  }
  return '其他';
}

export function regionGroupTag(region: string): string {
  const code = REGION_CODES[region] ?? REGION_CODES['其他'];
  return `sakura-region-${code}`;
}

function decodeUriComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isSupportedSubscriptionUrl(raw: string | null | undefined): boolean {
  try {
    const parsed = new URL(String(raw ?? '').trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function parseTrojanUri(line: string, index: number): { outbound: TrojanOutbound; name: string } {
  let parsed: URL;
  try {
    parsed = new URL(line);
  } catch {
    throw new Error(`node ${index} is not a valid URI`);
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'trojan') {
    throw new Error(`unsupported node scheme: ${scheme}`);
  }
  const host = parsed.hostname;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 0;
  if (!host || !port) {
    throw new Error(`node ${index} has no host or port`);
  }
  if (port < 1 || port > 65535) {
    throw new Error(`node ${index} has an invalid port`);
  }
  const password = decodeUriComponentSafe(parsed.username || '');
  if (!password) {
    throw new Error(`node ${index} has no password`);
  }
  const sni = parsed.searchParams.get('sni') || parsed.searchParams.get('peer') || host;
  const allowInsecure = (parsed.searchParams.get('allowInsecure') || '0').toLowerCase();
  const insecure = allowInsecure === '1' || allowInsecure === 'true';
  const rawAlpn = (parsed.searchParams.get('alpn') || '').trim();
  const alpn = rawAlpn
    ? rawAlpn
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    : [];
  const fp = (parsed.searchParams.get('fp') || '').trim();
  const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const name = decodeUriComponentSafe(rawHash).trim() || `${host}:${port}`;

  const tlsConfig: TrojanOutbound['tls'] = {
    enabled: true,
    server_name: sni,
    insecure,
  };
  if (alpn.length > 0) {
    tlsConfig.alpn = alpn;
  }
  if (fp) {
    tlsConfig.utls = { enabled: true, fingerprint: fp };
  }

  return {
    outbound: {
      type: 'trojan',
      server: host,
      server_port: port,
      password,
      domain_resolver: 'china-dns',
      tls: tlsConfig,
    },
    name,
  };
}

export function parseSubscriptionNodes(text: string, includeMultiplier = false): {
  outbounds: AnyOutbound[];
  names: Record<string, string>;
  schemes: Record<string, number>;
  regions: RegionSummary[];
  regionGroups: Record<string, RegionSummary>;
} {
  const nodes: TrojanOutbound[] = [];
  const names: Record<string, string> = {};
  const schemes: Record<string, number> = {};
  const seen = new Set<string>();
  const regionsMap: Record<string, RegionSummary> = {};

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('://')) {
      continue;
    }
    const scheme = line.split('://', 1)[0].toLowerCase();
    schemes[scheme] = (schemes[scheme] ?? 0) + 1;
    if (scheme !== 'trojan') {
      throw new Error(`unsupported node scheme: ${scheme}`);
    }
    const { outbound, name } = parseTrojanUri(line, nodes.length);
    if (INFO_NODE_REGEX.test(name)) {
      continue;
    }
    if (!includeMultiplier && name.includes('倍消耗')) {
      continue;
    }
    const dedupKey = JSON.stringify([
      outbound.server,
      outbound.server_port,
      outbound.password,
      outbound.tls.server_name,
      outbound.tls.insecure,
    ]);
    if (seen.has(dedupKey)) {
      continue;
    }
    seen.add(dedupKey);
    const tag = `sakura-${String(nodes.length).padStart(3, '0')}`;
    outbound.tag = tag;
    const region = detectNodeRegion(name);
    nodes.push(outbound);
    names[tag] = name;

    if (!regionsMap[region]) {
      regionsMap[region] = {
        name: region,
        code: REGION_CODES[region] ?? REGION_CODES['其他'],
        group: regionGroupTag(region),
        nodes: [],
        count: 0,
      };
    }
    regionsMap[region].nodes.push(tag);
  }

  if (nodes.length === 0) {
    throw new Error('no supported nodes found');
  }

  const regionOrder = Object.keys(REGION_CODES);
  const sortedRegionNames = Object.keys(regionsMap).sort((a, b) => {
    const ia = regionOrder.indexOf(a);
    const ib = regionOrder.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });

  const outbounds: AnyOutbound[] = [...nodes];
  const regionGroups: Record<string, RegionSummary> = {};
  const orderedRegions: RegionSummary[] = [];

  for (const region of sortedRegionNames) {
    const info = regionsMap[region];
    info.count = info.nodes.length;
    outbounds.push({
      type: 'selector',
      tag: info.group,
      outbounds: info.nodes,
      default: info.nodes[0],
      interrupt_exist_connections: false,
    });
    regionGroups[region] = info;
    orderedRegions.push(info);
  }

  outbounds.push({
    type: 'selector',
    tag: 'sakura',
    outbounds: orderedRegions.map((r) => r.group),
    default: orderedRegions[0].group,
    interrupt_exist_connections: false,
  });

  return { outbounds, names, schemes, regions: orderedRegions, regionGroups };
}

export function applyActiveRegion(
  outbounds: AnyOutbound[],
  regionGroups: Record<string, RegionSummary>,
  preferredRegion: string,
  defaultTag?: string | null,
): string {
  const keys = Object.keys(regionGroups);
  if (keys.length === 0) return preferredRegion;
  const activeRegion = regionGroups[preferredRegion] ? preferredRegion : keys[0];

  for (const [region, info] of Object.entries(regionGroups)) {
    const group = outbounds.find((o) => (o as SelectorOutbound).tag === info.group) as SelectorOutbound | undefined;
    if (!group) continue;
    if (region === activeRegion && defaultTag && info.nodes.includes(defaultTag)) {
      group.default = defaultTag;
    } else {
      group.default = info.nodes[0];
    }
  }

  const top = outbounds.find((o) => (o as SelectorOutbound).tag === 'sakura') as SelectorOutbound | undefined;
  if (top) {
    top.default = regionGroups[activeRegion].group;
  }
  return activeRegion;
}

interface HttpRawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function httpGetRaw(
  targetUrl: string,
  method: 'GET' | 'HEAD',
  userAgent: string,
  timeoutMs: number,
  discardBody = false,
  redirectsLeft = 5,
): Promise<HttpRawResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('unsupported subscription URL protocol'));
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(
      parsed,
      {
        method,
        headers: {
          'User-Agent': userAgent,
          Accept: '*/*',
          'Accept-Encoding': 'gzip, identity',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          let nextUrl: string;
          try {
            const next = new URL(res.headers.location, parsed);
            if (next.protocol !== 'http:' && next.protocol !== 'https:') {
              reject(new Error('unsupported subscription redirect protocol'));
              return;
            }
            if (parsed.protocol === 'https:' && next.protocol !== 'https:') {
              reject(new Error('refusing to downgrade HTTPS subscription redirect'));
              return;
            }
            nextUrl = next.toString();
          } catch (err) {
            reject(err);
            return;
          }
          httpGetRaw(nextUrl, method, userAgent, timeoutMs, discardBody, redirectsLeft - 1)
            .then(resolve)
            .catch(reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status}`));
          return;
        }
        if (discardBody || method === 'HEAD') {
          res.destroy();
          resolve({ statusCode: status, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_SUBSCRIPTION_BODY + 1) {
            req.destroy(new Error('subscription response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let body = Buffer.concat(chunks);
          const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (encoding === 'gzip') {
              body = zlib.gunzipSync(body, { maxOutputLength: MAX_SUBSCRIPTION_BODY + 1 });
            }
          } catch (err) {
            reject(err);
            return;
          }
          if (body.length > MAX_SUBSCRIPTION_BODY) {
            reject(new Error('subscription response is too large'));
            return;
          }
          resolve({ statusCode: status, headers: res.headers, body });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('subscription request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function fetchSubscriptionRemote(url: string, timeoutMs: number): Promise<{
  body: Buffer;
  userinfo: string | null;
  name: string | null;
}> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await httpGetRaw(url, 'GET', 'sing-box/1.14.3', timeoutMs);
      let userinfo = res.headers['subscription-userinfo']
        ? String(res.headers['subscription-userinfo'])
        : null;
      let name = extractContentDispositionName(
        res.headers['content-disposition'] ? String(res.headers['content-disposition']) : null,
      );

      if (!userinfo || !name) {
        for (const method of ['HEAD', 'GET'] as const) {
          try {
            const metaRes = await httpGetRaw(url, method, 'Clash/1.18.0', Math.min(timeoutMs, 8000), true);
            const fbUser = metaRes.headers['subscription-userinfo']
              ? String(metaRes.headers['subscription-userinfo'])
              : null;
            const fbName = extractContentDispositionName(
              metaRes.headers['content-disposition'] ? String(metaRes.headers['content-disposition']) : null,
            );
            userinfo = userinfo || fbUser;
            name = name || fbName;
            if (userinfo && name) break;
          } catch {
            // Ignore optional metadata fallback failure
          }
        }
      }

      return { body: res.body, userinfo, name };
    } catch (err) {
      lastError = err;
      if (attempt + 1 < 3) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

export function isSubscriptionFresh(outboundsPath: string, maxAgeHours: number): boolean {
  const existing = readJsonSafe<{ updated_at?: string } | null>(outboundsPath, null);
  if (!existing?.updated_at) return false;
  const normalized = String(existing.updated_at).replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const updatedMs = Date.parse(normalized);
  if (!Number.isFinite(updatedMs)) return false;
  return Date.now() - updatedMs <= maxAgeHours * 3600 * 1000;
}

export async function updateSubscription(
  root: string,
  options: {
    force?: boolean;
    maxAgeHours?: number;
    includeMultiplier?: boolean;
    timeoutMs?: number;
    fetcher?: (url: string, timeoutMs: number) => Promise<{ body: Buffer; userinfo: string | null; name: string | null }>;
  } = {},
): Promise<{
  ok: boolean;
  count: number;
  activeRegion?: string;
  runtimeSync?: RuntimeSubscriptionSyncResult;
  error?: string;
}> {
  const outboundsPath = path.join(root, 'state', 'sakura-outbounds.json');
  const statusPath = path.join(root, 'state', 'sakura-subscription.json');
  const maxAgeHours = options.maxAgeHours ?? 12;

  if (!options.force && isSubscriptionFresh(outboundsPath, maxAgeHours)) {
    const cached = readJsonSafe<{ count?: number; active_region?: string }>(outboundsPath, {});
    return { ok: true, count: cached.count ?? 0, activeRegion: cached.active_region };
  }

  const settings = loadSettings(root, false);
  const url = String(settings.SubscriptionUrl || '').trim();
  if (!url) {
    const error = 'subscription URL is not configured';
    writeJsonAtomic(statusPath, { updated_at: formatLocalIsoTimestamp(), ok: false, error });
    return { ok: false, count: 0, error };
  }
  if (!isSupportedSubscriptionUrl(url)) {
    const error = 'subscription URL is invalid';
    writeJsonAtomic(statusPath, { updated_at: formatLocalIsoTimestamp(), ok: false, error });
    return { ok: false, count: 0, error };
  }

  const previousStatus = readJsonSafe<Record<string, unknown>>(statusPath, {});

  try {
    const fetchFn = options.fetcher ?? fetchSubscriptionRemote;
    const { body, userinfo, name: remoteName } = await fetchFn(url, options.timeoutMs ?? 30_000);
    const name = remoteName || (typeof previousStatus.name === 'string' ? previousStatus.name : null);
    const traffic = parseSubscriptionUserinfo(userinfo);
    const text = decodeSubscriptionPayload(body);

    const selection = readJsonSafe<{ tag?: string }>(path.join(root, 'state', 'sakura-selection.json'), {});
    const parsed = parseSubscriptionNodes(text, Boolean(options.includeMultiplier));
    const activeRegion = applyActiveRegion(
      parsed.outbounds,
      parsed.regionGroups,
      settings.SakuraRegion || '美国',
      selection.tag,
    );

    const updatedAt = formatLocalIsoTimestamp();
    const totalEntries = Object.values(parsed.schemes).reduce((acc, v) => acc + v, 0);
    const count = Object.keys(parsed.names).length;

    const payload: OutboundsPayload = {
      version: 2,
      updated_at: updatedAt,
      count,
      entries: totalEntries,
      outbounds: parsed.outbounds,
      names: parsed.names,
      regions: parsed.regions,
      region_groups: parsed.regionGroups,
      active_region: activeRegion,
    };

    // Subscription fetches rotate relay ports. Push the fresh ports (including
    // multiplier nodes omitted from the main payload) into the runtime entries
    // before rewriting outbounds so both stay in sync.
    let runtimeSync: RuntimeSubscriptionSyncResult | undefined;
    try {
      const parsedAll = options.includeMultiplier ? parsed : parseSubscriptionNodes(text, true);
      runtimeSync = syncRuntimeOutboundsFromSubscription(root, parsedAll, updatedAt) ?? undefined;
    } catch {
      runtimeSync = undefined;
    }

    writeJsonAtomic(outboundsPath, payload);
    protectSecretFile(outboundsPath);
    writeJsonAtomic(statusPath, {
      updated_at: updatedAt,
      ok: true,
      count,
      entries: totalEntries,
      schemes: parsed.schemes,
      active_region: activeRegion,
      regions: parsed.regions,
      traffic,
      name,
      output: outboundsPath,
      runtime_sync: runtimeSync
        ? {
            matched: runtimeSync.matched,
            port_changed: runtimeSync.portChanged,
            server_changed: runtimeSync.serverChanged,
            added: runtimeSync.added,
          }
        : null,
      error: null,
    });

    return { ok: true, count, activeRegion, runtimeSync };
  } catch (err) {
    const previousOutbounds = readJsonSafe<{ count?: number }>(outboundsPath, {});
    const previousCount = Number(previousOutbounds.count ?? 0);
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    writeJsonAtomic(statusPath, {
      updated_at: formatLocalIsoTimestamp(),
      ok: false,
      stale: previousCount > 0,
      usable: previousCount > 0,
      count: previousCount,
      traffic: previousStatus.traffic ?? null,
      name: previousStatus.name ?? null,
      error: message,
      output: outboundsPath,
    });
    return { ok: false, count: previousCount, error: message };
  }
}

export async function importSubscriptionUrl(root: string, rawUrl: string): Promise<{ count: number; updatedAt: string }> {
  const url = String(rawUrl || '').trim();
  if (!isSupportedSubscriptionUrl(url)) {
    throw new Error('请输入以 http:// 或 https:// 开头的有效订阅地址。');
  }
  updateLocalSettings(root, { SubscriptionUrl: url });
  const result = await updateSubscription(root, { force: true });
  if (!result.ok) {
    throw new Error(result.error || '订阅导入未生成可用节点。');
  }
  const status = readJsonSafe<{ count?: number; updated_at?: string }>(
    path.join(root, 'state', 'sakura-subscription.json'),
    {},
  );
  return { count: status.count ?? result.count, updatedAt: status.updated_at ?? formatLocalIsoTimestamp() };
}
