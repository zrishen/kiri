import type { VirtualLanSettings, VirtualLanTransport } from './types';

export interface VirtualLanRouteLabel {
  label: string;
  hint: string | null;
}

export function formatVirtualLanTransportLabel(
  transport: VirtualLanTransport,
  enableP2p = false,
): string {
  if (transport === 'direct') return enableP2p ? '直连 · P2P' : '直连';
  return '中转（VLESS）';
}

export function virtualLanConfigEquals(
  a: VirtualLanSettings | null | undefined,
  b: VirtualLanSettings | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.enabled === b.enabled &&
    a.networkName === b.networkName &&
    a.networkSecret === b.networkSecret &&
    a.hostname === b.hostname &&
    a.ipv4 === b.ipv4 &&
    a.subnetCidr === b.subnetCidr &&
    a.devName === b.devName &&
    a.relayPort === b.relayPort &&
    a.remoteAddress === b.remoteAddress &&
    a.remotePort === b.remotePort &&
    a.rpcPort === b.rpcPort &&
    a.transport === b.transport &&
    a.directAddress === b.directAddress &&
    a.directPort === b.directPort &&
    a.directProtocol === b.directProtocol &&
    a.enableP2p === b.enableP2p
  );
}

/**
 * Translates EasyTier's route cost strings into readable UI labels.
 * EasyTier reports direct peers as "p2p" and multi-hop routes as "relay(<hops>)".
 */
export function formatVirtualLanRoute(cost: string): VirtualLanRouteLabel {
  const raw = String(cost ?? '').trim();
  if (!raw) return { label: '未知', hint: null };
  const lower = raw.toLowerCase();
  if (lower === 'local') return { label: '本机', hint: null };
  if (lower === 'p2p') return { label: '直连', hint: 'P2P 直连' };

  const relay = /^relay\((\d+)\)$/i.exec(raw);
  if (relay) {
    const hops = Number.parseInt(relay[1], 10);
    if (Number.isFinite(hops) && hops > 1) {
      return {
        label: `中转 · ${hops} 跳`,
        hint: `经 ${hops - 1} 个节点转发`,
      };
    }
    return { label: '中转', hint: null };
  }
  if (lower === 'relay') return { label: '中转', hint: null };
  return { label: raw, hint: null };
}
