export interface HealthRecordForRefresh {
  pending_switch?: unknown;
  consecutive_below_threshold?: number;
  last_health?: {
    checked_at?: string;
    health?: string;
  } | null;
}

function parseTimestampEpochSeconds(value?: string | null): number | null {
  if (!value) return null;
  const normalized = String(value).replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export function reloadDecision(
  health: HealthRecordForRefresh | null | undefined,
  nowSeconds = Date.now() / 1000,
): { reload: boolean; reason: string } {
  if (!health || typeof health !== 'object') {
    return { reload: false, reason: 'missing_health_state' };
  }
  if (health.pending_switch) {
    return { reload: false, reason: 'pending_switch_active' };
  }
  const last = health.last_health;
  if (!last || typeof last !== 'object') {
    return { reload: false, reason: 'missing_last_health' };
  }
  const checkedEpoch = parseTimestampEpochSeconds(last.checked_at);
  if (checkedEpoch === null) {
    return { reload: false, reason: 'invalid_checked_at' };
  }
  const age = nowSeconds - checkedEpoch;
  if (age < 0 || age > 900) {
    return { reload: false, reason: 'stale_health_record' };
  }
  const state = String(last.health || '');
  const consecutive = Number(health.consecutive_below_threshold ?? 0);
  if (state === 'disconnected') {
    return { reload: true, reason: 'route_disconnected' };
  }
  if ((state === 'low' || state === 'blocked') && consecutive >= 2) {
    return { reload: true, reason: 'sustained_degradation' };
  }
  return { reload: false, reason: 'route_healthy' };
}
