import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './atomic-fs';

export interface RuntimeNodeOutbound {
  type: 'trojan';
  tag: string;
  server: string;
  server_port: number;
  password: string;
  tls: {
    enabled: boolean;
    server_name: string;
    insecure?: boolean;
  };
  /** Where the entry came from, e.g. a SakuraCat helper memory/endpoint sync. */
  source?: string;
  /** ISO timestamp of the last time this server/port was verified current. */
  verified_at?: string;
}

export interface RuntimeEntryMeta {
  source?: string;
  verified_at?: string;
}

export interface RuntimeOutboundsPayload {
  updated_at: string;
  region: string;
  group: string;
  names: Record<string, string>;
  /** Kept at top level so sing-box outbounds never receive metadata fields. */
  entry_meta?: Record<string, RuntimeEntryMeta>;
  nodes: RuntimeNodeOutbound[];
}

export const RUNTIME_GROUP_TAG = 'runtime';
export const RUNTIME_REGION_NAME = '运行时';
export const RUNTIME_REGION_CODE = 'rt';

export function runtimeOutboundsPath(root: string): string {
  return path.join(root, 'state', 'runtime-outbounds.json');
}

export function loadRuntimeOutbounds(root: string): RuntimeOutboundsPayload | null {
  try {
    const raw = fs.readFileSync(runtimeOutboundsPath(root), 'utf-8');
    const parsed = JSON.parse(raw) as {
      updated_at?: unknown;
      region?: unknown;
      group?: unknown;
      names?: unknown;
      entry_meta?: unknown;
      nodes?: unknown;
    } | null;
    if (!parsed || !Array.isArray(parsed.nodes)) return null;
    const rawMeta =
      parsed.entry_meta && typeof parsed.entry_meta === 'object' && !Array.isArray(parsed.entry_meta)
        ? (parsed.entry_meta as Record<string, unknown>)
        : {};
    const nodes: RuntimeNodeOutbound[] = [];
    const entryMeta: Record<string, RuntimeEntryMeta> = {};
    for (const item of parsed.nodes) {
      if (!item || typeof item !== 'object') continue;
      const node = item as Record<string, unknown>;
      const tls = node.tls && typeof node.tls === 'object' ? (node.tls as Record<string, unknown>) : null;
      if (
        node.type !== 'trojan' ||
        typeof node.tag !== 'string' ||
        node.tag.length === 0 ||
        typeof node.server !== 'string' ||
        node.server.length === 0 ||
        !Number.isFinite(Number(node.server_port)) ||
        typeof node.password !== 'string' ||
        node.password.length === 0 ||
        !tls ||
        typeof tls.server_name !== 'string' ||
        tls.server_name.length === 0
      ) {
        continue;
      }
      const rawEntryMeta =
        rawMeta[node.tag] && typeof rawMeta[node.tag] === 'object'
          ? (rawMeta[node.tag] as Record<string, unknown>)
          : undefined;
      const source =
        typeof rawEntryMeta?.source === 'string'
          ? rawEntryMeta.source
          : typeof node.source === 'string'
            ? node.source
            : undefined;
      const verifiedAt =
        typeof rawEntryMeta?.verified_at === 'string'
          ? rawEntryMeta.verified_at
          : typeof node.verified_at === 'string'
            ? node.verified_at
            : undefined;
      const cleanTls: RuntimeNodeOutbound['tls'] = {
        enabled: Boolean(tls.enabled),
        server_name: tls.server_name,
      };
      if (typeof tls.insecure === 'boolean') cleanTls.insecure = tls.insecure;
      const clean: RuntimeNodeOutbound = {
        type: 'trojan',
        tag: node.tag,
        server: node.server,
        server_port: Number(node.server_port),
        password: node.password,
        tls: cleanTls,
      };
      if (source || verifiedAt) {
        const meta: RuntimeEntryMeta = {};
        if (source) {
          meta.source = source;
          clean.source = source;
        }
        if (verifiedAt) {
          meta.verified_at = verifiedAt;
          clean.verified_at = verifiedAt;
        }
        entryMeta[node.tag] = meta;
      }
      nodes.push(clean);
    }
    if (nodes.length === 0) return null;
    return {
      updated_at: String(parsed.updated_at || ''),
      region: String(parsed.region || RUNTIME_REGION_NAME),
      group: String(parsed.group || RUNTIME_GROUP_TAG),
      names: parsed.names && typeof parsed.names === 'object' ? (parsed.names as Record<string, string>) : {},
      entry_meta: Object.keys(entryMeta).length > 0 ? entryMeta : undefined,
      nodes,
    };
  } catch {
    return null;
  }
}

export function findRuntimeNode(
  root: string,
  tag: string,
): { payload: RuntimeOutboundsPayload; node: RuntimeNodeOutbound } | null {
  const payload = loadRuntimeOutbounds(root);
  if (!payload) return null;
  const node = payload.nodes.find((item) => item.tag === tag);
  if (!node) return null;
  return { payload, node };
}

export interface RuntimeSubscriptionSnapshot {
  outbounds: ReadonlyArray<object>;
  names: Record<string, string>;
}

export interface RuntimeSubscriptionSyncResult {
  total: number;
  matched: number;
  portChanged: number;
  updatedAt: string;
}

interface SubscriptionEntryCandidate {
  server_port: number;
  password: string;
  server_name: string;
}

/**
 * Refreshes runtime entry ports/credentials from a freshly fetched subscription.
 * The runtime entry host (e.g. iepl/relay hostname) is preserved; only the port,
 * password and TLS server_name follow the subscription. Metadata is stored at
 * the top level (`entry_meta`) so sing-box outbounds stay clean.
 */
export function syncRuntimeOutboundsFromSubscription(
  root: string,
  snapshot: RuntimeSubscriptionSnapshot,
  nowIso: string = new Date().toISOString(),
): RuntimeSubscriptionSyncResult | null {
  const file = runtimeOutboundsPath(root);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const existing = raw as {
    region?: unknown;
    group?: unknown;
    names?: unknown;
    entry_meta?: unknown;
    nodes?: unknown;
  };
  if (!Array.isArray(existing.nodes)) return null;

  const outboundByTag = new Map<string, Record<string, unknown>>();
  for (const rawItem of snapshot.outbounds ?? []) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    const tag = typeof item.tag === 'string' ? item.tag : '';
    if (tag) outboundByTag.set(tag, item);
  }
  const candidates = new Map<string, SubscriptionEntryCandidate | null>();
  for (const [tag, name] of Object.entries(snapshot.names ?? {})) {
    if (typeof name !== 'string' || !name) continue;
    const item = outboundByTag.get(tag);
    if (!item || item.type !== 'trojan') continue;
    const tls = item.tls && typeof item.tls === 'object' ? (item.tls as Record<string, unknown>) : null;
    const port = Number(item.server_port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (typeof item.password !== 'string' || item.password.length === 0) continue;
    if (!tls || typeof tls.server_name !== 'string' || tls.server_name.length === 0) continue;
    if (candidates.has(name)) {
      candidates.set(name, null);
      continue;
    }
    candidates.set(name, {
      server_port: port,
      password: item.password,
      server_name: tls.server_name,
    });
  }
  if (candidates.size === 0) return null;

  const rawNames =
    existing.names && typeof existing.names === 'object' && !Array.isArray(existing.names)
      ? (existing.names as Record<string, unknown>)
      : {};
  const names: Record<string, string> = {};
  for (const [tag, value] of Object.entries(rawNames)) {
    if (typeof value === 'string') names[tag] = value;
  }
  const rawMeta =
    existing.entry_meta && typeof existing.entry_meta === 'object' && !Array.isArray(existing.entry_meta)
      ? (existing.entry_meta as Record<string, unknown>)
      : {};
  const entryMeta: Record<string, RuntimeEntryMeta> = {};
  for (const [tag, value] of Object.entries(rawMeta)) {
    if (!value || typeof value !== 'object') continue;
    const meta = value as Record<string, unknown>;
    const clean: RuntimeEntryMeta = {};
    if (typeof meta.source === 'string') clean.source = meta.source;
    if (typeof meta.verified_at === 'string') clean.verified_at = meta.verified_at;
    if (clean.source || clean.verified_at) entryMeta[tag] = clean;
  }

  const nodes: RuntimeNodeOutbound[] = [];
  let matched = 0;
  let portChanged = 0;
  for (const item of existing.nodes) {
    if (!item || typeof item !== 'object') continue;
    const node = item as Record<string, unknown>;
    const tls = node.tls && typeof node.tls === 'object' ? (node.tls as Record<string, unknown>) : null;
    if (
      node.type !== 'trojan' ||
      typeof node.tag !== 'string' ||
      node.tag.length === 0 ||
      typeof node.server !== 'string' ||
      node.server.length === 0 ||
      !Number.isFinite(Number(node.server_port)) ||
      typeof node.password !== 'string' ||
      node.password.length === 0 ||
      !tls ||
      typeof tls.server_name !== 'string' ||
      tls.server_name.length === 0
    ) {
      continue;
    }
    const cleanTls: RuntimeNodeOutbound['tls'] = {
      enabled: Boolean(tls.enabled),
      server_name: tls.server_name,
    };
    if (typeof tls.insecure === 'boolean') cleanTls.insecure = tls.insecure;
    const clean: RuntimeNodeOutbound = {
      type: 'trojan',
      tag: node.tag,
      server: node.server,
      server_port: Number(node.server_port),
      password: node.password,
      tls: cleanTls,
    };
    const rawName = names[node.tag];
    const nodeName = typeof rawName === 'string' ? rawName : '';
    const candidate = nodeName ? candidates.get(nodeName) : null;
    if (candidate) {
      matched += 1;
      if (clean.server_port !== candidate.server_port) {
        portChanged += 1;
      }
      clean.server_port = candidate.server_port;
      clean.password = candidate.password;
      clean.tls.server_name = candidate.server_name;
      entryMeta[clean.tag] = {
        source: 'subscription-refresh',
        verified_at: nowIso,
      };
    }
    nodes.push(clean);
  }
  if (nodes.length === 0 || matched === 0) return null;

  const payload: RuntimeOutboundsPayload = {
    updated_at: nowIso,
    region: String(existing.region || RUNTIME_REGION_NAME),
    group: String(existing.group || RUNTIME_GROUP_TAG),
    names,
    entry_meta: Object.keys(entryMeta).length > 0 ? entryMeta : undefined,
    nodes,
  };
  writeJsonAtomic(file, payload);
  return { total: nodes.length, matched, portChanged, updatedAt: nowIso };
}

/**
 * Adds the runtime node group to a generated outbound list:
 * - clones the runtime trojan nodes and gives them the shared domain resolver;
 * - appends a selector group that exposes the runtime nodes;
 * - adds the group tag to the top-level "sakura" selector so the group can be
 *   selected by the UI (setSelector('sakura', 'runtime')).
 *
 * The subscription region groups remain untouched so automatic selection keeps
 * operating on the subscription pool only.
 */
export function mergeRuntimeOutbounds(
  outbounds: Array<Record<string, unknown>>,
  runtime: RuntimeOutboundsPayload,
  domainResolver = 'china-dns',
  bindIface = '',
  detour = '',
): Array<Record<string, unknown>> {
  const groupTag = runtime.group || RUNTIME_GROUP_TAG;
  if (outbounds.some((item) => String(item.tag || '') === groupTag)) {
    return outbounds;
  }

  const runtimeOutbounds = runtime.nodes.map((node) => {
    const clean = structuredClone(node) as RuntimeNodeOutbound & Record<string, unknown>;
    delete clean.source;
    delete clean.verified_at;
    return {
      ...clean,
      domain_resolver: { server: domainResolver },
      ...(detour
        ? { detour }
        : bindIface
          ? { bind_interface: bindIface }
          : {}),
    };
  });

  const selector = {
    type: 'selector',
    tag: groupTag,
    outbounds: runtime.nodes.map((node) => node.tag),
    default: runtime.nodes[0]?.tag,
    interrupt_exist_connections: false,
  };

  const merged = [...outbounds];
  const sakura = merged.find(
    (item) => item.type === 'selector' && String(item.tag || '') === 'sakura',
  ) as { outbounds?: unknown[] } | undefined;
  if (sakura) {
    const members = Array.isArray(sakura.outbounds) ? sakura.outbounds.map(String) : [];
    if (!members.includes(groupTag)) {
      sakura.outbounds = [...members, groupTag];
    }
  }

  const sakuraIndex = merged.findIndex(
    (item) => item.type === 'selector' && String(item.tag || '') === 'sakura',
  );
  const insertAt = sakuraIndex >= 0 ? sakuraIndex : merged.length;
  merged.splice(insertAt, 0, ...runtimeOutbounds, selector);
  return merged;
}
