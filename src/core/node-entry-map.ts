import type { RuntimeNodeOutbound, RuntimeOutboundsPayload } from './runtime-outbounds';

export interface SubscriptionNodeEntry {
  name?: string;
  type?: string;
  server?: string;
  serverPort?: number;
  password?: string;
  sni?: string;
}

export interface NodeEntryOverride {
  server: string;
  serverPort: number;
  /**
   * verified-runtime: the runtime entry was recently synced from SakuraCat and
   * its server/port are authoritative even if the subscription port differs.
   * port-match: both snapshots agree on the port.
   * iepl-subscription-port: the runtime snapshot port rotated; the subscription
   * port is fresher and was verified against the provider's runtime entry.
   */
  mode: 'verified-runtime' | 'port-match' | 'iepl-subscription-port';
}

export const RUNTIME_VERIFIED_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Indexes runtime nodes by display name. Duplicate names are intentionally
 * omitted: an ambiguous name must never override a subscription node.
 */
export function buildRuntimeEntryIndex(
  payload: RuntimeOutboundsPayload | null | undefined,
): Map<string, RuntimeNodeOutbound> {
  const candidates = new Map<string, RuntimeNodeOutbound | null>();
  if (!payload) return new Map();
  for (const node of payload.nodes) {
    const name = payload.names[node.tag];
    if (!name) continue;
    if (candidates.has(name)) {
      candidates.set(name, null);
      continue;
    }
    candidates.set(name, node);
  }
  const index = new Map<string, RuntimeNodeOutbound>();
  for (const [name, node] of candidates) {
    if (node) index.set(name, node);
  }
  return index;
}

function validPort(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
}

/**
 * Chooses the provider's runtime entry for a subscription node when both
 * sources describe the same trojan endpoint.
 *
 * SakuraCat connects IEPL lines through the provider's domestic entry
 * hostnames (iepl*.ioioioioioio.com), while the plain subscription hands out
 * Sclass-*.catcat321.com hostnames that resolve overseas. After a sync from
 * SakuraCat's helper, runtime nodes carry a recent verified_at timestamp and
 * their server/port are authoritative for every matched node. Without a fresh
 * verification, ports are only trusted when they match the subscription port;
 * for IEPL lines whose port rotated, the runtime hostname is combined with the
 * subscription port. Relay/direct lines rotate independently and are left
 * untouched until the runtime snapshot is refreshed.
 */
export function resolveNodeEntryOverride(
  subscription: SubscriptionNodeEntry,
  runtime: RuntimeNodeOutbound | undefined,
  nowMs: number = Date.now(),
): NodeEntryOverride | null {
  if (!runtime || !subscription.name) return null;
  if (subscription.type !== 'trojan' || runtime.type !== 'trojan') return null;
  if (!subscription.server || !runtime.server) return null;
  if (!validPort(subscription.serverPort) || !validPort(runtime.server_port)) return null;

  const subscriptionSni = (subscription.sni ?? '').toLowerCase();
  const runtimeSni = (runtime.tls?.server_name ?? '').toLowerCase();
  if (!subscriptionSni || subscriptionSni !== runtimeSni) return null;
  if (!subscription.password || subscription.password !== runtime.password) return null;

  const verifiedAt = runtime.verified_at ? Date.parse(runtime.verified_at) : NaN;
  if (Number.isFinite(verifiedAt)) {
    const age = nowMs - verifiedAt;
    if (age >= -5 * 60 * 1000 && age <= RUNTIME_VERIFIED_TTL_MS) {
      return { server: runtime.server, serverPort: runtime.server_port, mode: 'verified-runtime' };
    }
  }

  if (runtime.server_port === subscription.serverPort) {
    return { server: runtime.server, serverPort: runtime.server_port, mode: 'port-match' };
  }
  if (/IEPL/i.test(subscription.name) && !/中转|直连/.test(subscription.name)) {
    return {
      server: runtime.server,
      serverPort: subscription.serverPort,
      mode: 'iepl-subscription-port',
    };
  }
  return null;
}
