import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { formatLocalIsoTimestamp, readJsonSafe, writeJsonAtomic } from './atomic-fs';
import { getPhysicalIpv4Address } from './network';
import { AnyOutbound, OutboundsPayload, TrojanOutbound } from './subscription';
import { AUTO_SELECT_PROBE_URL } from '../shared/probes';
import { GatewaySettings } from '../shared/types';

export const DEFAULT_DNS_RESOLVERS = ['223.5.5.5', '119.29.29.29', '114.114.114.114'];
export const MAX_ENDPOINTS_PER_NODE = 3;

export interface EndpointProbeRecord {
  ok: boolean;
  tcp_ms?: number;
  tls_ms?: number;
  total_ms?: number;
  error?: string;
  checked_at: string;
}

export interface HostIpHistoryItem {
  sources: string[];
  first_seen: string;
  last_seen: string;
  last_success?: string;
  last_latency_ms?: number;
  last_failure?: string;
  last_error?: string;
}

export interface EndpointCatalogState {
  version: number;
  initialized_at?: string;
  last_full_probe?: string;
  updated_at?: string;
  hosts: Record<
    string,
    {
      ips: Record<string, HostIpHistoryItem>;
      retired?: Record<string, { retired_at: string; reason: string }>;
    }
  >;
  nodes: Record<
    string,
    {
      host: string;
      port: number;
      sni: string;
      name: string;
      probes: Record<string, EndpointProbeRecord>;
    }
  >;
  last_cleanup?: Record<string, unknown>;
  last_run?: Record<string, unknown>;
}

interface NodeDefinition {
  tag: string;
  host: string;
  port: number;
  sni: string;
  name: string;
}

function parseEpochSeconds(value?: string | null): number {
  if (!value) return 0;
  const normalized = String(value).replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms / 1000 : 0;
}

function skipDnsName(data: Buffer, offset: number): number {
  let pos = offset;
  while (pos < data.length) {
    const length = data[pos];
    if ((length & 0xc0) === 0xc0) {
      return pos + 2;
    }
    pos += 1;
    if (length === 0) {
      return pos;
    }
    pos += length;
  }
  return pos;
}

export function parseDnsARecords(data: Buffer): string[] {
  if (data.length < 12) return [];
  const questions = data.readUInt16BE(4);
  const answers = data.readUInt16BE(6);
  let offset = 12;
  for (let i = 0; i < questions; i += 1) {
    offset = skipDnsName(data, offset) + 4;
  }
  const addresses: string[] = [];
  for (let i = 0; i < answers; i += 1) {
    if (offset >= data.length) break;
    offset = skipDnsName(data, offset);
    if (offset + 10 > data.length) break;
    const kind = data.readUInt16BE(offset);
    const length = data.readUInt16BE(offset + 8);
    offset += 10;
    if (kind === 1 && length === 4 && offset + 4 <= data.length) {
      addresses.push(`${data[offset]}.${data[offset + 1]}.${data[offset + 2]}.${data[offset + 3]}`);
    }
    offset += length;
  }
  return addresses;
}

export function queryUdpDnsA(hostname: string, server: string, timeoutMs = 2000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const txId = crypto.randomBytes(2).readUInt16BE(0);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(txId, 0);
    header.writeUInt16BE(0x0100, 2);
    header.writeUInt16BE(1, 4);

    const labels: Buffer[] = [header];
    for (const part of hostname.replace(/\.$/, '').split('.')) {
      const encoded = Buffer.from(part, 'ascii');
      labels.push(Buffer.from([encoded.length]), encoded);
    }
    labels.push(Buffer.from([0, 0, 1, 0, 1]));
    const packet = Buffer.concat(labels);

    const client = dgram.createSocket('udp4');
    let settled = false;
    const finish = (err: Error | null, ips?: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.close();
      } catch {
        // Ignore
      }
      if (err) reject(err);
      else resolve(ips || []);
    };

    const timer = setTimeout(() => finish(new Error('DNS query timeout')), timeoutMs);
    client.once('error', (err) => finish(err));
    client.once('message', (msg) => {
      if (msg.length < 12 || msg.readUInt16BE(0) !== txId) {
        finish(new Error('DNS transaction mismatch'));
        return;
      }
      finish(null, parseDnsARecords(msg));
    });
    client.send(packet, 53, server, (err) => {
      if (err) finish(err);
    });
  });
}

export async function discoverHostIps(hostname: string, resolvers = DEFAULT_DNS_RESOLVERS): Promise<string[]> {
  if (net.isIPv4(hostname)) {
    return [hostname];
  }
  const found = new Set<string>();
  await Promise.all(
    resolvers.map(async (server) => {
      try {
        const ips = await queryUdpDnsA(hostname, server, 2000);
        for (const ip of ips) found.add(ip);
      } catch {
        // Ignore single resolver failure
      }
    }),
  );
  try {
    const sysAddrs = await dns.promises.lookup(hostname, { family: 4, all: true });
    for (const entry of sysAddrs) {
      if (entry.address) found.add(entry.address);
    }
  } catch {
    // Ignore lookup failure
  }
  return Array.from(found).sort();
}

export function probeTcpTlsEndpoint(
  ip: string,
  port: number,
  sni: string,
  bindAddress?: string,
  timeoutMs = 2500,
): Promise<Omit<EndpointProbeRecord, 'checked_at'>> {
  return new Promise((resolve) => {
    const startNs = process.hrtime.bigint();
    let settled = false;
    let rawSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;

    const finish = (record: Omit<EndpointProbeRecord, 'checked_at'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        tlsSocket?.destroy();
      } catch {
        // Ignore
      }
      try {
        rawSocket?.destroy();
      } catch {
        // Ignore
      }
      resolve(record);
    };

    const timer = setTimeout(() => finish({ ok: false, error: 'TimeoutError' }), timeoutMs);

    try {
      rawSocket = net.connect({
        host: ip,
        port,
        family: 4,
        ...(bindAddress ? { localAddress: bindAddress } : {}),
      });
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.name : 'ConnectError' });
      return;
    }

    rawSocket.once('error', (err) => finish({ ok: false, error: err.name || 'SocketError' }));
    rawSocket.once('connect', () => {
      const connectedNs = process.hrtime.bigint();
      tlsSocket = tls.connect({
        socket: rawSocket!,
        servername: net.isIP(sni || ip) ? undefined : sni || undefined,
        rejectUnauthorized: false,
      });
      tlsSocket.once('error', (err) => finish({ ok: false, error: err.name || 'TlsError' }));
      tlsSocket.once('secureConnect', () => {
        const doneNs = process.hrtime.bigint();
        const tcpMs = Math.round(Number(connectedNs - startNs) / 1e6);
        const tlsMs = Math.round(Number(doneNs - connectedNs) / 1e6);
        const totalMs = Math.round(Number(doneNs - startNs) / 1e6);
        finish({ ok: true, tcp_ms: tcpMs, tls_ms: tlsMs, total_ms: totalMs });
      });
    });
  });
}

function extractNodeDefinitions(source: OutboundsPayload): Record<string, NodeDefinition> {
  const nodes: Record<string, NodeDefinition> = {};
  for (const raw of source.outbounds || []) {
    const item = raw as Partial<Omit<TrojanOutbound, 'type'>> & { type?: string; tag?: string };
    if (item.type === 'selector' || item.type === 'urltest') continue;
    if (!item.tag || !item.server || !item.server_port) continue;
    nodes[item.tag] = {
      tag: item.tag,
      host: item.server,
      port: Number(item.server_port),
      sni: item.tls?.server_name || item.server,
      name: source.names?.[item.tag] || item.tag,
    };
  }
  return nodes;
}

export function mergeHostIps(catalog: EndpointCatalogState, host: string, ips: string[], sourceLabel: string): void {
  if (!catalog.hosts[host]) {
    catalog.hosts[host] = { ips: {} };
  }
  const stamp = formatLocalIsoTimestamp();
  for (const ip of ips) {
    if (!catalog.hosts[host].ips[ip]) {
      catalog.hosts[host].ips[ip] = { sources: [], first_seen: stamp, last_seen: stamp };
    }
    const entry = catalog.hosts[host].ips[ip];
    if (!entry.sources.includes(sourceLabel)) {
      entry.sources.push(sourceLabel);
    }
    entry.last_seen = stamp;
  }
}

export function filterRetiredEndpoints(
  catalog: EndpointCatalogState,
  nodes: Record<string, NodeDefinition>,
  failureRetentionDays: number,
  nowSeconds = Date.now() / 1000,
): { suppressed_retired: number; expired_tombstones: number } {
  const maxAge = Math.max(1, failureRetentionDays) * 86400;
  let removed = 0;
  let expired = 0;

  for (const [host, hostVal] of Object.entries(catalog.hosts || {})) {
    const retired = hostVal.retired || {};
    const activeRetired: Record<string, { retired_at: string; reason: string }> = {};
    for (const [ip, item] of Object.entries(retired)) {
      const retiredEpoch = parseEpochSeconds(item.retired_at);
      const age = retiredEpoch ? nowSeconds - retiredEpoch : null;
      if (age !== null && age <= maxAge) {
        activeRetired[ip] = item;
      } else {
        expired += 1;
      }
    }
    hostVal.retired = activeRetired;
    for (const ip of Object.keys(hostVal.ips || {})) {
      if (activeRetired[ip]) {
        delete hostVal.ips[ip];
        removed += 1;
      }
    }
    for (const node of Object.values(nodes)) {
      if (node.host !== host) continue;
      const probes = catalog.nodes?.[node.tag]?.probes;
      if (!probes) continue;
      for (const ip of Object.keys(activeRetired)) {
        delete probes[ip];
      }
    }
  }
  return { suppressed_retired: removed, expired_tombstones: expired };
}

function positiveIntSetting(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.trunc(n);
}

export function pruneEndpointCatalog(
  catalog: EndpointCatalogState,
  nodes: Record<string, NodeDefinition>,
  settings: Partial<GatewaySettings>,
  nowSeconds = Date.now() / 1000,
): Record<string, unknown> {
  const successDays = positiveIntSetting(settings.SakuraEndpointSuccessRetentionDays, 30);
  const failureDays = positiveIntSetting(settings.SakuraEndpointFailureRetentionDays, 7);
  const perHost = positiveIntSetting(settings.SakuraEndpointHistoryPerHost, 24);

  const removedExpired: Array<{ host: string; ip: string }> = [];
  const removedCapped: Array<{ host: string; ip: string; retired?: boolean }> = [];
  const removedNodes: string[] = [];

  for (const [host, hostVal] of Object.entries(catalog.hosts || {})) {
    const retained: Record<string, HostIpHistoryItem> = {};
    for (const [ip, item] of Object.entries(hostVal.ips || {})) {
      const successEpoch = parseEpochSeconds(item.last_success);
      const firstEpoch = parseEpochSeconds(item.first_seen);
      const keep = successEpoch
        ? nowSeconds - successEpoch <= successDays * 86400
        : firstEpoch > 0 && nowSeconds - firstEpoch <= failureDays * 86400;
      if (keep) {
        retained[ip] = item;
      } else {
        removedExpired.push({ host, ip });
        hostVal.retired = hostVal.retired || {};
        hostVal.retired[ip] = { retired_at: formatLocalIsoTimestamp(), reason: 'expired_history' };
      }
    }

    let retired = hostVal.retired || {};
    const activeEntries = Object.entries(retained);
    const retiredEntries = Object.entries(retired);

    if (activeEntries.length + retiredEntries.length > perHost) {
      activeEntries.sort((a, b) => {
        const sA = a[1].last_success ? 1 : 0;
        const sB = b[1].last_success ? 1 : 0;
        if (sA !== sB) return sB - sA;
        const lsDiff = parseEpochSeconds(b[1].last_success) - parseEpochSeconds(a[1].last_success);
        if (lsDiff !== 0) return lsDiff;
        const seenDiff = parseEpochSeconds(b[1].last_seen) - parseEpochSeconds(a[1].last_seen);
        if (seenDiff !== 0) return seenDiff;
        return a[0].localeCompare(b[0]);
      });

      const keepActive = activeEntries.slice(0, Math.min(activeEntries.length, perHost));
      const remaining = perHost - keepActive.length;
      retiredEntries.sort((a, b) => parseEpochSeconds(b[1].retired_at) - parseEpochSeconds(a[1].retired_at));
      const keepRetired = retiredEntries.slice(0, remaining);

      for (const [ip] of activeEntries.slice(keepActive.length)) {
        removedCapped.push({ host, ip });
      }
      for (const [ip] of retiredEntries.slice(keepRetired.length)) {
        removedCapped.push({ host, ip, retired: true });
      }
      hostVal.ips = Object.fromEntries(keepActive);
      retired = Object.fromEntries(keepRetired);
    } else {
      hostVal.ips = retained;
    }
    hostVal.retired = retired;
  }

  for (const tag of Object.keys(catalog.nodes || {})) {
    if (!nodes[tag]) {
      removedNodes.push(tag);
      delete catalog.nodes[tag];
      continue;
    }
    const hostIps = catalog.hosts[nodes[tag].host]?.ips || {};
    const probes = catalog.nodes[tag].probes || {};
    catalog.nodes[tag].probes = Object.fromEntries(
      Object.entries(probes).filter(([ip]) => Boolean(hostIps[ip])),
    );
  }

  const cleanup = {
    checked_at: formatLocalIsoTimestamp(),
    success_retention_days: successDays,
    failure_retention_days: failureDays,
    history_per_host: perHost,
    removed_expired: removedExpired.length,
    removed_capped: removedCapped.length,
    removed_nodes: removedNodes.length,
    remaining_hosts: Object.keys(catalog.hosts || {}).length,
    remaining_endpoints: Object.values(catalog.hosts || {}).reduce(
      (sum, h) => sum + Object.keys(h.ips || {}).length,
      0,
    ),
    retired_tombstones: Object.values(catalog.hosts || {}).reduce(
      (sum, h) => sum + Object.keys(h.retired || {}).length,
      0,
    ),
  };
  catalog.last_cleanup = cleanup;
  return cleanup;
}

function selectProbeCandidates(
  catalog: EndpointCatalogState,
  node: NodeDefinition,
  probes: Record<string, EndpointProbeRecord>,
  limit: number,
): string[] {
  const hostIps = catalog.hosts[node.host]?.ips || {};
  return Object.keys(hostIps)
    .sort((ipA, ipB) => {
      const unseenA = probes[ipA]?.checked_at ? 0 : 1;
      const unseenB = probes[ipB]?.checked_at ? 0 : 1;
      if (unseenA !== unseenB) return unseenB - unseenA;
      const seenDiff = parseEpochSeconds(hostIps[ipB]?.last_seen) - parseEpochSeconds(hostIps[ipA]?.last_seen);
      if (seenDiff !== 0) return seenDiff;
      const succDiff = parseEpochSeconds(hostIps[ipB]?.last_success) - parseEpochSeconds(hostIps[ipA]?.last_success);
      if (succDiff !== 0) return succDiff;
      return ipA.localeCompare(ipB);
    })
    .slice(0, limit);
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]);
    }
  });
  await Promise.all(runners);
  return results;
}

export function renderRuntimeOutbounds(
  source: OutboundsPayload,
  catalog: EndpointCatalogState,
  healthMinutes = 5,
  refreshMinutes = 60,
  nowSeconds = Date.now() / 1000,
): OutboundsPayload {
  const nodes = extractNodeDefinitions(source);
  const healthyMap: Record<string, Array<{ ms: number; ip: string; probe: EndpointProbeRecord }>> = {};

  for (const tag of Object.keys(nodes)) {
    const probes = catalog.nodes?.[tag]?.probes || {};
    const good: Array<{ ms: number; ip: string; probe: EndpointProbeRecord }> = [];
    for (const [ip, record] of Object.entries(probes)) {
      if (!record.ok) continue;
      const checked = parseEpochSeconds(record.checked_at);
      if (!checked || nowSeconds - checked > refreshMinutes * 60 * 2) continue;
      good.push({ ms: Number(record.total_ms ?? 999999), ip, probe: record });
    }
    good.sort((a, b) => a.ms - b.ms || a.ip.localeCompare(b.ip));
    healthyMap[tag] = good.slice(0, MAX_ENDPOINTS_PER_NODE);
  }

  const outbounds: AnyOutbound[] = [];
  let nodesWithCandidates = 0;
  let endpointCount = 0;
  const nodeSummary: Record<string, Array<{ ip: string; probe_ms?: number }>> = {};

  for (const rawItem of source.outbounds || []) {
    const item = rawItem as Partial<Omit<TrojanOutbound, 'type'>> & { tag?: string; type?: string };
    const tag = item.tag;
    if (!tag || !nodes[tag] || item.type === 'selector' || item.type === 'urltest') {
      outbounds.push(rawItem);
      continue;
    }
    const candidates = healthyMap[tag] || [];
    if (candidates.length === 0) {
      outbounds.push(rawItem);
      continue;
    }
    const childrenTags: string[] = [];
    candidates.forEach((cand, idx) => {
      const epTag = `${tag}-ep${idx + 1}`;
      childrenTags.push(epTag);
      outbounds.push({
        ...structuredClone(rawItem as TrojanOutbound),
        tag: epTag,
        server: cand.ip,
      });
    });
    outbounds.push({
      type: 'urltest',
      tag,
      outbounds: childrenTags,
      url: AUTO_SELECT_PROBE_URL,
      interval: `${Math.max(1, Math.trunc(healthMinutes))}m`,
      tolerance: 50,
      interrupt_exist_connections: false,
    });
    nodesWithCandidates += 1;
    endpointCount += candidates.length;
    nodeSummary[tag] = candidates.map((c) => ({ ip: c.ip, probe_ms: c.probe.total_ms }));
  }

  return {
    ...structuredClone(source),
    outbounds,
    endpoint_selection: {
      updated_at: catalog.updated_at,
      nodes_with_candidates: nodesWithCandidates,
      endpoint_count: endpointCount,
      nodes: nodeSummary,
      health_check_minutes: healthMinutes,
      refresh_minutes: refreshMinutes,
      history_cleanup: catalog.last_cleanup,
    },
  };
}

export async function refreshAndRenderEndpoints(
  root: string,
  settings: GatewaySettings,
  options: {
    force?: boolean;
    bindAddressOverride?: string;
    dnsResolverFn?: (host: string, resolvers: string[]) => Promise<string[]>;
    probeFn?: (ip: string, port: number, sni: string, bindAddr?: string) => Promise<Omit<EndpointProbeRecord, 'checked_at'>>;
  } = {},
): Promise<OutboundsPayload> {
  const sourcePath = path.join(root, 'state', 'sakura-outbounds.json');
  const catalogPath = path.join(root, 'state', 'sakura-endpoints.json');
  const seedsPath = path.join(root, 'state', 'sakura-endpoint-seeds.json');
  const runtimePath = path.join(root, 'state', 'sakura-outbounds.runtime.json');

  const source = readJsonSafe<OutboundsPayload | null>(sourcePath, null);
  if (!source || !Array.isArray(source.outbounds) || source.outbounds.length < 2) {
    throw new Error('Sakura subscription outbounds are missing or invalid.');
  }

  const catalog = readJsonSafe<EndpointCatalogState>(catalogPath, { version: 2, hosts: {}, nodes: {} });
  catalog.version = 2;
  catalog.hosts = catalog.hosts || {};
  catalog.nodes = catalog.nodes || {};

  if (!catalog.initialized_at) {
    const seeds = readJsonSafe<Record<string, string[] | { ips?: string[]; source?: string }>>(seedsPath, {});
    for (const [host, val] of Object.entries(seeds)) {
      if (Array.isArray(val)) {
        mergeHostIps(catalog, host, val, 'seed');
      } else if (val && Array.isArray(val.ips)) {
        mergeHostIps(catalog, host, val.ips, val.source || 'seed');
      }
    }
    catalog.initialized_at = formatLocalIsoTimestamp();
  }

  const nodes = extractNodeDefinitions(source);
  const refreshMinutes = positiveIntSetting(settings.SakuraEndpointRefreshMinutes, 60);
  const lastFullEpoch = parseEpochSeconds(catalog.last_full_probe);
  const probeAll = Boolean(options.force) || !lastFullEpoch || Date.now() / 1000 - lastFullEpoch >= refreshMinutes * 60;

  const uniqueHosts = Array.from(new Set(Object.values(nodes).map((n) => n.host))).sort();
  if (probeAll && uniqueHosts.length > 0) {
    const resolvers = settings.NodeEndpointDnsResolvers?.length
      ? settings.NodeEndpointDnsResolvers
      : DEFAULT_DNS_RESOLVERS;
    const discoverFn = options.dnsResolverFn ?? discoverHostIps;
    const resolvedLists = await mapWithConcurrency(uniqueHosts, 8, (h) => discoverFn(h, resolvers));
    uniqueHosts.forEach((host, idx) => {
      mergeHostIps(catalog, host, resolvedLists[idx], 'dns');
    });
  }

  const retiredStats = filterRetiredEndpoints(
    catalog,
    nodes,
    positiveIntSetting(settings.SakuraEndpointFailureRetentionDays, 7),
  );

  const bindAddress =
    options.bindAddressOverride !== undefined
      ? options.bindAddressOverride
      : settings.PhysicalInterface
        ? getPhysicalIpv4Address(settings.PhysicalInterface)
        : undefined;

  const probeLimit = positiveIntSetting(settings.SakuraEndpointProbeCandidatesPerNode, 8);
  const jobs: Array<{ tag: string; node: NodeDefinition; ip: string }> = [];

  for (const [tag, node] of Object.entries(nodes)) {
    if (!catalog.nodes[tag]) {
      catalog.nodes[tag] = { host: node.host, port: node.port, sni: node.sni, name: node.name, probes: {} };
    } else {
      const previous = catalog.nodes[tag];
      const endpointChanged =
        previous.host !== node.host || previous.port !== node.port || previous.sni !== node.sni;
      previous.host = node.host;
      previous.port = node.port;
      previous.sni = node.sni;
      previous.name = node.name;
      // Probes are tied to the old host/port/SNI tuple and must not leak into
      // the new endpoint metadata after a subscription rotates a node.
      previous.probes = endpointChanged ? {} : previous.probes || {};
    }
    const candidates = selectProbeCandidates(catalog, node, catalog.nodes[tag].probes, probeLimit);
    for (const ip of candidates) {
      const existing = catalog.nodes[tag].probes[ip];
      if (!probeAll && existing?.checked_at) continue;
      jobs.push({ tag, node, ip });
    }
  }

  const doProbe = options.probeFn ?? probeTcpTlsEndpoint;
  const probeResults = await mapWithConcurrency(jobs, 24, async (job) => ({
    ...job,
    result: await doProbe(job.ip, job.node.port, job.node.sni, bindAddress),
  }));

  const stamp = formatLocalIsoTimestamp();
  let successful = 0;
  for (const item of probeResults) {
    const record: EndpointProbeRecord = { ...item.result, checked_at: stamp };
    catalog.nodes[item.tag].probes[item.ip] = record;
    const hostEntry = catalog.hosts[item.node.host]?.ips?.[item.ip];
    if (hostEntry) {
      if (record.ok) {
        hostEntry.last_success = stamp;
        hostEntry.last_latency_ms = record.total_ms;
        successful += 1;
      } else {
        hostEntry.last_failure = stamp;
        hostEntry.last_error = record.error;
      }
    }
  }

  if (probeAll) {
    catalog.last_full_probe = stamp;
  }
  const cleanup = pruneEndpointCatalog(catalog, nodes, settings);
  catalog.updated_at = stamp;
  catalog.last_run = {
    nodes: Object.keys(nodes).length,
    hosts: uniqueHosts.length,
    probes: jobs.length,
    successful,
    refresh_minutes: refreshMinutes,
    retired_filter: retiredStats,
    cleanup,
  };

  writeJsonAtomic(catalogPath, catalog);

  const rendered = renderRuntimeOutbounds(
    source,
    catalog,
    Number(settings.SakuraHealthCheckMinutes ?? 5),
    refreshMinutes,
  );
  writeJsonAtomic(runtimePath, rendered);
  return rendered;
}
