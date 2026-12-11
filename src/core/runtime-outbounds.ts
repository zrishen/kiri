import fs from 'node:fs';
import path from 'node:path';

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
}

export interface RuntimeOutboundsPayload {
  updated_at: string;
  region: string;
  group: string;
  names: Record<string, string>;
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
    const parsed = JSON.parse(raw) as Partial<RuntimeOutboundsPayload> | null;
    if (!parsed || !Array.isArray(parsed.nodes)) return null;
    const nodes = parsed.nodes.filter(
      (node): node is RuntimeNodeOutbound =>
        Boolean(node) &&
        node.type === 'trojan' &&
        typeof node.tag === 'string' &&
        node.tag.length > 0 &&
        typeof node.server === 'string' &&
        node.server.length > 0 &&
        Number.isFinite(Number(node.server_port)) &&
        typeof node.password === 'string',
    );
    if (nodes.length === 0) return null;
    return {
      updated_at: String(parsed.updated_at || ''),
      region: String(parsed.region || RUNTIME_REGION_NAME),
      group: String(parsed.group || RUNTIME_GROUP_TAG),
      names: parsed.names && typeof parsed.names === 'object' ? (parsed.names as Record<string, string>) : {},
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
): Array<Record<string, unknown>> {
  const groupTag = runtime.group || RUNTIME_GROUP_TAG;
  if (outbounds.some((item) => String(item.tag || '') === groupTag)) {
    return outbounds;
  }

  const runtimeOutbounds = runtime.nodes.map((node) => ({
    ...structuredClone(node),
    domain_resolver: { server: domainResolver },
    ...(bindIface ? { bind_interface: bindIface } : {}),
  }));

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
