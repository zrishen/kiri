import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  protectSecretFile,
  readJsonSafe,
  readTextSafe,
  stableStringify,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-fs';
import { normalizeVirtualLanSettings } from './easytier';
import { getAdapterDnsServers, isPhysicalAdapterUp } from './network';
import { DEFAULT_SETTINGS, loadSettings, resolveSingBoxBinary } from './settings';
import { OutboundsPayload } from './subscription';
import { loadRuntimeOutbounds, mergeRuntimeOutbounds } from './runtime-outbounds';
import { buildRuntimeEntryIndex, resolveNodeEntryOverride } from './node-entry-map';
import { HEALTH_CHECK_DOWNLOAD_DOMAIN } from '../shared/domains';
import { DefaultRoute, ProxyMode } from '../shared/types';
import geoIpCnCidrs from './data/geoip-cn.json';

const GEOIP_CN_TAG = 'geoip-cn';

// Private, link-local and CGNAT ranges must never enter the Kiri TUN. The
// direct outbound is bound to the physical adapter, so capturing traffic that
// belongs to LAN, ZeroTier/Tailscale or other virtual adapters would force it
// out the wrong interface and break local/VPN connectivity.
export const DEFAULT_TUN_EXCLUDE_ADDRESSES = [
  '127.0.0.0/8',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '100.64.0.0/10',
  'fc00::/7',
  'fe80::/10',
];

function ensureGeoIpRuleSet(filePath: string): void {
  const content = JSON.stringify({ version: 1, rules: [{ ip_cidr: geoIpCnCidrs }] });
  let existing = '';
  try {
    existing = fs.readFileSync(filePath, 'utf8');
  } catch {
    // Missing file: write it below.
  }
  if (existing === content) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeTextAtomic(filePath, content);
}

export function normalizeDefaultRoute(raw: unknown, hasDomestic: boolean): DefaultRoute {
  switch (String(raw ?? '').trim().toLowerCase()) {
    case 'direct':
      return 'direct';
    case 'domestic':
      return hasDomestic ? 'domestic' : 'direct';
    case 'foreign':
      return 'foreign';
    case 'geoip':
      // GeoIP fallback needs both relays to choose between; without a
      // domestic relay the only remaining proxy fallback is overseas.
      return hasDomestic ? 'geoip' : 'foreign';
    default:
      return hasDomestic ? 'domestic' : 'direct';
  }
}

export function normalizeProxyMode(raw?: string | null): ProxyMode {
  switch (String(raw || '').trim().toLowerCase()) {
    case 'direct':
      return 'Direct';
    case 'domestic':
      return 'Domestic';
    case 'foreign':
    case 'global':
      return 'Foreign';
    default:
      return 'Rule';
  }
}

export function ensureControllerSecret(root: string): string {
  const secretPath = path.join(root, 'state', 'controller-secret.txt');
  const existing = readTextSafe(secretPath, '').trim();
  if (existing.length >= 16) {
    protectSecretFile(secretPath);
    return existing;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  writeTextAtomic(secretPath, generated);
  protectSecretFile(secretPath);
  return generated;
}

export interface GenerateConfigOptions {
  proxyOnly?: boolean;
  outputName?: string;
  skipSingBoxCheck?: boolean;
  skipAdapterCheck?: boolean;
  skipEndpointRefresh?: boolean;
  directDnsOverride?: string;
}

export async function generateSingBoxConfig(
  root: string,
  options: GenerateConfigOptions = {},
): Promise<{ configPath: string; configHash: string; nodeCount: number }> {
  const settings = loadSettings(root, !options.skipAdapterCheck);
  const enableTun = !options.proxyOnly && settings.TunEnabled !== false;

  if (enableTun && !settings.PhysicalInterface) {
    throw new Error('未检测到可用物理网卡，请在 config/settings.local.json 中配置 PhysicalInterface。');
  }
  if (enableTun && !options.skipAdapterCheck && !isPhysicalAdapterUp(settings.PhysicalInterface)) {
    throw new Error(`物理网卡不可用或未连接：${settings.PhysicalInterface}`);
  }

  const bindIface = settings.PhysicalInterface || '';
  const secret = ensureControllerSecret(root);
  const directDomains = (settings.DirectDomains || []).map((d) => String(d).trim()).filter(Boolean);
  const domesticDomains = (settings.DomesticDomains || []).map((d) => String(d).trim()).filter(Boolean);
  // Built-in foreign domains are always merged in so existing installations get
  // new defaults on upgrade; user entries are appended and never removed.
  const foreignDomains = Array.from(
    new Set([
      ...DEFAULT_SETTINGS.ForeignDomains,
      ...(settings.ForeignDomains || []).map((d) => String(d).trim()).filter(Boolean),
    ]),
  );

  const domesticRaw = settings.DomesticUpstream || {};
  const domesticType = String(domesticRaw.type || '').trim();
  if (domesticType === 'selector' || domesticType === 'urltest') {
    throw new Error('国内代理只支持单条服务器配置。');
  }
  const hasDomestic = Boolean(domesticType);
  const virtualLan = normalizeVirtualLanSettings(settings.VirtualLan);
  const directLanHost =
    virtualLan.enabled && virtualLan.transport === 'direct'
      ? String(virtualLan.directAddress || '').trim()
      : '';
  const directLanIpVer = directLanHost ? net.isIP(directLanHost) : 0;
  const directLanCidr =
    directLanIpVer === 4 ? `${directLanHost}/32` : directLanIpVer === 6 ? `${directLanHost}/128` : '';
  const directLanDomain = directLanHost && directLanIpVer === 0 ? directLanHost : '';
  const effectiveDefaultRoute = normalizeDefaultRoute(settings.DefaultRoute, hasDomestic);
  const chainDomestic = Boolean(settings.SakuraViaDomestic) && hasDomestic;
  const geoIpFallback = effectiveDefaultRoute === 'geoip' && hasDomestic;
  const geoIpRuleSetPath = path.resolve(root, 'state', 'rule-sets', 'geoip-cn.json');

  const adapterDns =
    options.directDnsOverride !== undefined
      ? options.directDnsOverride
        ? [options.directDnsOverride]
        : []
      : bindIface
        ? getAdapterDnsServers(bindIface)
        : [];
  const directDnsIp = adapterDns[0] || '';
  const directDnsServer = directDnsIp ? 'direct-dns' : 'china-dns';

  const dnsServers: Array<Record<string, unknown>> = [];
  if (directDnsIp) {
    dnsServers.push({
      type: 'udp',
      tag: 'direct-dns',
      server: directDnsIp,
      server_port: 53,
      detour: 'direct',
    });
  }
  // Bootstrap resolver used only to resolve the DoH endpoint hostname.
  dnsServers.push({
    type: 'udp',
    tag: 'bootstrap',
    server: '223.5.5.5',
    server_port: 53,
    detour: 'direct',
  });
  // Domestic/default resolution goes through Aliyun DoH instead of plain UDP.
  dnsServers.push({
    type: 'https',
    tag: 'china-dns',
    server: 'dns.alidns.com',
    server_port: 443,
    path: '/dns-query',
    domain_resolver: 'bootstrap',
    detour: 'direct',
  });
  dnsServers.push({
    type: 'https',
    tag: 'remote-dns',
    server: '1.1.1.1',
    server_port: 443,
    path: '/dns-query',
    tls: { enabled: true, server_name: 'cloudflare-dns.com' },
    detour: 'sakura',
  });

  const dnsRules: Array<Record<string, unknown>> = [
    { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
    { domain_suffix: ['lan', 'local', 'arpa'], action: 'route', server: directDnsServer },
    ...(directLanDomain
      ? [{ domain: [directLanDomain], action: 'route', server: directDnsServer }]
      : []),
    { clash_mode: 'Direct', action: 'route', server: directDnsServer },
    { clash_mode: 'Domestic', action: 'route', server: 'china-dns' },
    { clash_mode: 'Foreign', action: 'route', server: 'remote-dns' },
  ];
  if (directDomains.length > 0) {
    dnsRules.push({ domain_suffix: directDomains, action: 'route', server: directDnsServer });
  }
  if (domesticDomains.length > 0 && hasDomestic) {
    dnsRules.push({ domain_suffix: domesticDomains, action: 'route', server: 'china-dns' });
  }
  if (foreignDomains.length > 0) {
    dnsRules.push({ domain_suffix: foreignDomains, action: 'route', server: 'remote-dns' });
  }

  const directOutbound: Record<string, unknown> = {
    type: 'direct',
    tag: 'direct',
    domain_resolver: { server: directDnsServer },
  };
  if (bindIface) {
    directOutbound.bind_interface = bindIface;
  }
  const outbounds: Array<Record<string, unknown>> = [directOutbound];

  const routeRules: Array<Record<string, unknown>> = [
    { inbound: ['dns-in'], action: 'hijack-dns' },
    { port: 53, action: 'hijack-dns' },
    // Short-circuit private IPs and direct Virtual LAN endpoints before sniff
    // so server-speaks-first TCP protocols (SSH/RDP/DB/SMB) and EasyTier never
    // pay a 300ms sniff wait or get encapsulated through a proxy.
    { ip_is_private: true, action: 'route', outbound: 'direct' },
    ...(directLanCidr ? [{ ip_cidr: [directLanCidr], action: 'route', outbound: 'direct' }] : []),
    { action: 'sniff', timeout: '300ms' },
  ];
  routeRules.push(
    { domain_suffix: ['lan', 'local'], action: 'route', outbound: 'direct' },
    ...(directLanDomain ? [{ domain: [directLanDomain], action: 'route', outbound: 'direct' }] : []),
    // Pin the health-check download probe to the selected foreign node so it
    // cannot fall through to the Rule-mode domestic fallback.
    { domain_suffix: [HEALTH_CHECK_DOWNLOAD_DOMAIN], action: 'route', outbound: 'sakura' },
    { clash_mode: 'Direct', action: 'route', outbound: 'direct' },
    { clash_mode: 'Domestic', action: 'route', outbound: hasDomestic ? 'domestic' : 'direct' },
    { clash_mode: 'Foreign', action: 'route', outbound: 'sakura' },
  );
  if (directDomains.length > 0) {
    routeRules.push({ domain_suffix: directDomains, action: 'route', outbound: 'direct' });
  }
  if (domesticDomains.length > 0 && hasDomestic) {
    routeRules.push({ domain_suffix: domesticDomains, action: 'route', outbound: 'domestic' });
  }
  if (foreignDomains.length > 0) {
    routeRules.push({ domain_suffix: foreignDomains, action: 'route', outbound: 'sakura' });
  }

  // Resolve remaining destination domains through the proxied remote DNS only
  // when the fallback route actually goes overseas or needs unpolluted IPs for
  // GeoIP matching. When DefaultRoute is direct or domestic, unmatched domains
  // should resolve via local/china DNS to avoid extra overseas RTT and wrong CDN IPs.
  if (effectiveDefaultRoute === 'foreign' || effectiveDefaultRoute === 'geoip') {
    routeRules.push({ action: 'resolve', server: 'remote-dns' });
  }

  // GeoIP fallback: after all three whitelists and the final domain
  // resolution, send Chinese IPs through the domestic relay and let the rest
  // fall through to the overseas relay. Private/direct/domestic/foreign list
  // matches above still win.
  if (geoIpFallback) {
    routeRules.push({ rule_set: [GEOIP_CN_TAG], action: 'route', outbound: 'domestic' });
  }

  const upstreamFile = path.join(root, 'state', 'sakura-outbounds.json');
  const sourceUpstream = readJsonSafe<OutboundsPayload | null>(upstreamFile, null);
  const hasSakuraGroup = Boolean(
    sourceUpstream?.outbounds?.some((o) => (o as { tag?: string }).tag === 'sakura'),
  );
  if (!sourceUpstream || !Array.isArray(sourceUpstream.outbounds) || sourceUpstream.outbounds.length < 2 || !hasSakuraGroup) {
    throw new Error('尚未导入可用的节点订阅，请先在「线路配置」页导入订阅地址。');
  }

  // Always use fresh subscription domain outbounds resolved live via china-dns
  // instead of freezing historical IPs in sakura-outbounds.runtime.json.
  const renderedUpstream: OutboundsPayload = sourceUpstream;
  const runtimeOutbounds = loadRuntimeOutbounds(root);
  const runtimeEntryIndex = buildRuntimeEntryIndex(runtimeOutbounds);

  for (const rawOutbound of renderedUpstream.outbounds) {
    const copy = structuredClone(rawOutbound) as Record<string, unknown>;
    if (copy.type !== 'selector' && copy.type !== 'urltest') {
      const tag = String(copy.tag || '');
      const subscriptionName = sourceUpstream.names?.[tag];
      const tls = copy.tls as { server_name?: unknown } | undefined;
      const entryOverride = resolveNodeEntryOverride(
        {
          name: subscriptionName,
          type: typeof copy.type === 'string' ? copy.type : undefined,
          server: typeof copy.server === 'string' ? copy.server : undefined,
          serverPort: Number(copy.server_port),
          password: typeof copy.password === 'string' ? copy.password : undefined,
          sni: typeof tls?.server_name === 'string' ? tls.server_name : undefined,
        },
        subscriptionName ? runtimeEntryIndex.get(subscriptionName) : undefined,
      );
      if (entryOverride) {
        copy.server = entryOverride.server;
        copy.server_port = entryOverride.serverPort;
      }
      copy.domain_resolver = { server: 'china-dns' };
      if (chainDomestic) {
        copy.detour = 'domestic';
        delete copy.bind_interface;
      } else if (bindIface) {
        copy.bind_interface = bindIface;
      }
    }
    outbounds.push(copy);
  }

  if (hasDomestic) {
    if (outbounds.some((o) => String(o.tag || '') === 'domestic')) {
      throw new Error('国内代理配置与现有节点冲突。');
    }
    const domestic: Record<string, unknown> = {
      ...structuredClone(domesticRaw),
      tag: 'domestic',
      domain_resolver: { server: 'china-dns' },
    };
    if (bindIface) {
      domestic.bind_interface = bindIface;
    }
    outbounds.push(domestic);
  }

  const renderedOutbounds = runtimeOutbounds
    ? mergeRuntimeOutbounds(
        outbounds,
        runtimeOutbounds,
        'china-dns',
        bindIface,
        chainDomestic ? 'domestic' : '',
      )
    : outbounds;

  const finalOutbound =
    effectiveDefaultRoute === 'foreign' || effectiveDefaultRoute === 'geoip'
      ? 'sakura'
      : effectiveDefaultRoute === 'domestic' && hasDomestic
        ? 'domestic'
        : 'direct';
  const finalDns =
    effectiveDefaultRoute === 'foreign' || effectiveDefaultRoute === 'geoip'
      ? 'remote-dns'
      : effectiveDefaultRoute === 'domestic'
        ? 'china-dns'
        : directDnsServer;
  const savedProxyMode = readTextSafe(path.join(root, 'state', 'proxy-mode.txt'), '').trim();
  const defaultMode = normalizeProxyMode(savedProxyMode);

  const extraTunExcludeAddress = Array.isArray(settings.TunExcludeAddress)
    ? settings.TunExcludeAddress
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : [];
  const tunExcludeAddress = Array.from(
    new Set([
      ...DEFAULT_TUN_EXCLUDE_ADDRESSES,
      ...extraTunExcludeAddress,
      ...(virtualLan.enabled && virtualLan.subnetCidr ? [virtualLan.subnetCidr] : []),
      ...(directLanCidr ? [directLanCidr] : []),
    ]),
  );

  const inbounds: Array<Record<string, unknown>> = [
    { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: Number(settings.MixedPort) },
    { type: 'direct', tag: 'dns-in', listen: '127.0.0.1', listen_port: Number(settings.DnsPort) },
  ];

  if (enableTun) {
    if (!String(settings.TunName || '').trim()) {
      throw new Error('TunName 不能为空。');
    }
    inbounds.unshift({
      type: 'tun',
      tag: 'tun-in',
      interface_name: settings.TunName,
      address: ['172.31.255.1/30', 'fdfe:dcba:9876::1/120'],
      mtu: 1500,
      auto_route: true,
      strict_route: false,
      dns_mode: 'native',
      stack: 'mixed',
      route_exclude_address: tunExcludeAddress,
    });
  }

  if (geoIpFallback) {
    ensureGeoIpRuleSet(geoIpRuleSetPath);
  }

  const configObject = {
    log: {
      level: 'warn',
      timestamp: true,
      output: path.join(root, 'logs', 'sing-box.log'),
    },
    dns: {
      servers: dnsServers,
      rules: dnsRules,
      final: finalDns,
      reverse_mapping: true,
      strategy: 'ipv4_only',
    },
    inbounds,
    outbounds: renderedOutbounds,
    route: {
      auto_detect_interface: true,
      ...(geoIpFallback
        ? {
            rule_set: [
              {
                type: 'local',
                tag: GEOIP_CN_TAG,
                format: 'source',
                path: geoIpRuleSetPath,
              },
            ],
          }
        : {}),
      rules: routeRules,
      final: finalOutbound,
      default_domain_resolver: { server: 'china-dns' },
    },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${settings.ControllerPort}`,
        secret,
        default_mode: defaultMode,
      },
    },
  };

  let fileName = options.proxyOnly ? 'config.proxy.json' : 'config.json';
  if (options.outputName) {
    if (path.basename(options.outputName) !== options.outputName) {
      throw new Error('outputName must be a file name only.');
    }
    fileName = options.outputName;
  }

  const targetPath = path.join(root, 'config', fileName);
  const stagingPath = `${targetPath}.stage`;
  const rollbackDir = path.join(root, 'work', 'rollback');
  const backupPath = path.join(rollbackDir, `${fileName}.previous`);

  const canonicalJson = stableStringify(configObject);
  const configHash = crypto.createHash('sha256').update(canonicalJson, 'utf-8').digest('hex');

  fs.mkdirSync(rollbackDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  fs.writeFileSync(stagingPath, canonicalJson, 'utf-8');

  try {
    if (!options.skipSingBoxCheck) {
      const singBox = resolveSingBoxBinary(root);
      if (!fs.existsSync(singBox)) {
        throw new Error(`未找到内核可执行文件：${singBox}`);
      }
      execFileSync(singBox, ['check', '-D', root, '-c', stagingPath], {
        stdio: 'pipe',
        windowsHide: true,
        timeout: 15_000,
      });
    }

    if (fs.existsSync(targetPath)) {
      fs.copyFileSync(targetPath, backupPath);
      protectSecretFile(backupPath);
    }
    fs.renameSync(stagingPath, targetPath);
    protectSecretFile(targetPath);
  } finally {
    if (fs.existsSync(stagingPath)) {
      try {
        fs.unlinkSync(stagingPath);
      } catch {
        // Ignore
      }
    }
  }

  const nodeCount = Number(renderedUpstream.count ?? 0);
  writeJsonAtomic(path.join(root, 'state', 'upstream.json'), {
    Mode: 'split',
    NodeCount: nodeCount,
    DirectDomains: directDomains.length,
    DomesticDomains: domesticDomains.length,
    ForeignDomains: foreignDomains.length,
    DefaultRoute: effectiveDefaultRoute,
    DomesticConfigured: hasDomestic,
    UpdatedAt: new Date().toISOString(),
  });

  return { configPath: targetPath, configHash, nodeCount };
}
