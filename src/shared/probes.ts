// Latency probe targets aligned with SakuraCat's Vortex/mihomo behavior.
// Single-node tests mirror SakuraCat's node page probe; automatic selection
// mirrors the URLTest health check used by its subscription groups.
export const NODE_DELAY_PROBE_URL = 'http://www.gstatic.com/generate_204';
export const NODE_DELAY_PROBE_TIMEOUT_MS = 12_000;
export const AUTO_SELECT_PROBE_URL = 'http://cp.cloudflare.com/generate_204';
