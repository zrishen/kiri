import { GatewaySettings } from '../shared/types';

export interface RoutePolicy {
  minimumEffectiveKbps: number;
  minimumBodyKbps: number;
  maximumFirstByteMs: number;
  healthyScore: number;
  switchScoreMargin: number;
  switchRatio: number;
  stickySeconds: number;
  recoveryBackoffSeconds: number[];
  targetEffectiveKbps: number;
  targetBodyKbps: number;
}

export interface RouteSampleInput {
  ok?: boolean;
  complete?: boolean;
  chatgpt_ok?: boolean | null;
  effective_throughput_kbps?: number | null;
  throughput_kbps?: number | null;
  first_byte_ms?: number | null;
  stability?: number | null;
  health?: string | null;
}

export interface RouteAssessment {
  health: 'healthy' | 'low' | 'blocked' | 'disconnected';
  score: number;
  reasons: string[];
  effective_kbps: number;
  body_kbps: number;
  first_byte_ms: number;
  stability: number;
}

function toPositiveNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

export function buildBackoffSequence(baseInput: number, maxInput: number): number[] {
  const base = Math.max(1, baseInput);
  const maximum = Math.max(base, maxInput);
  const seq: number[] = [];
  let current = base;
  while (current < maximum && seq.length < 8) {
    seq.push(current);
    current *= 2;
  }
  if (!seq.includes(maximum)) {
    seq.push(maximum);
  }
  return seq;
}

export const DEFAULT_ROUTE_POLICY: RoutePolicy = {
  minimumEffectiveKbps: 15,
  minimumBodyKbps: 30,
  maximumFirstByteMs: 3000,
  healthyScore: 0.43,
  switchScoreMargin: 0.08,
  switchRatio: 1.15,
  stickySeconds: 600,
  recoveryBackoffSeconds: [60, 120, 300, 600, 1200, 1800],
  targetEffectiveKbps: 80,
  targetBodyKbps: 160,
};

export function policyFromSettings(settings: Partial<GatewaySettings>): RoutePolicy {
  const minEffectiveRaw = settings.SakuraMinimumEffectiveKBps ?? settings.SakuraMinimumThroughputKBps ?? 15;
  const baseBackoff = toPositiveNumber(settings.SakuraRecoveryBackoffSeconds, 60) || 60;
  const maxBackoff = toPositiveNumber(settings.SakuraRecoveryMaxSeconds, 1800) || 1800;

  return {
    minimumEffectiveKbps: toPositiveNumber(minEffectiveRaw, 15),
    minimumBodyKbps: toPositiveNumber(settings.SakuraMinimumBodyKBps ?? 30, 30),
    maximumFirstByteMs: toPositiveNumber(settings.SakuraMaxFirstByteMs ?? 3000, 3000),
    healthyScore: Math.min(1, toPositiveNumber(settings.SakuraHealthyScore ?? 0.43, 0.43)),
    switchScoreMargin: toPositiveNumber(settings.SakuraSwitchScoreMargin ?? 0.08, 0.08),
    switchRatio: Math.max(1, toPositiveNumber(settings.SakuraSwitchRatio ?? 1.15, 1.15)),
    stickySeconds: toPositiveNumber(settings.SakuraStickySeconds ?? 600, 600),
    recoveryBackoffSeconds: buildBackoffSequence(baseBackoff, maxBackoff),
    targetEffectiveKbps: 80,
    targetBodyKbps: 160,
  };
}

export function assessRoute(result: RouteSampleInput, policy: RoutePolicy = DEFAULT_ROUTE_POLICY): RouteAssessment {
  const healthHint = result.health ?? null;
  const ok =
    result.ok !== undefined
      ? Boolean(result.ok)
      : healthHint
        ? healthHint !== 'disconnected'
        : false;
  const complete = result.complete !== undefined ? Boolean(result.complete) : ok;
  let chatgptOk = result.chatgpt_ok;
  if (chatgptOk === undefined || chatgptOk === null) {
    if (healthHint === 'blocked') {
      chatgptOk = false;
    }
  }

  const effective = toPositiveNumber(
    result.effective_throughput_kbps !== undefined && result.effective_throughput_kbps !== null
      ? result.effective_throughput_kbps
      : result.throughput_kbps,
    0,
  );
  const body = toPositiveNumber(result.throughput_kbps, 0);
  const first = toPositiveNumber(result.first_byte_ms, 0);
  const stability = Math.min(1, toPositiveNumber(result.stability ?? 1, 1));

  if (chatgptOk === false) {
    return {
      health: 'blocked',
      score: 0,
      reasons: ['chatgpt_blocked'],
      effective_kbps: effective,
      body_kbps: body,
      first_byte_ms: first,
      stability,
    };
  }
  if (!ok || !complete) {
    return {
      health: 'disconnected',
      score: 0,
      reasons: ['disconnected'],
      effective_kbps: effective,
      body_kbps: body,
      first_byte_ms: first,
      stability,
    };
  }

  const effectiveScore = Math.min(1, effective / Math.max(0.001, policy.targetEffectiveKbps));
  const bodyScore = Math.min(1, body / Math.max(0.001, policy.targetBodyKbps));
  const firstScore =
    first <= 0 || policy.maximumFirstByteMs <= 0
      ? 1
      : Math.max(0, 1 - first / policy.maximumFirstByteMs);

  const rawScore = 0.45 * effectiveScore + 0.30 * bodyScore + 0.15 * firstScore + 0.10 * stability;
  const score = Math.round(rawScore * 10000) / 10000;

  const reasons: string[] = [];
  if (effective < policy.minimumEffectiveKbps) reasons.push('effective_below_floor');
  if (policy.minimumBodyKbps > 0 && body < policy.minimumBodyKbps) reasons.push('body_below_floor');
  if (policy.maximumFirstByteMs > 0 && first > policy.maximumFirstByteMs) reasons.push('first_byte_above_limit');
  if (score < policy.healthyScore) reasons.push('score_below_healthy');

  if (reasons.length > 0) {
    return {
      health: 'low',
      score,
      reasons,
      effective_kbps: effective,
      body_kbps: body,
      first_byte_ms: first,
      stability,
    };
  }

  return {
    health: 'healthy',
    score,
    reasons: ['healthy'],
    effective_kbps: effective,
    body_kbps: body,
    first_byte_ms: first,
    stability,
  };
}

export function classifyHealth(
  result: RouteSampleInput,
  policy: RoutePolicy = DEFAULT_ROUTE_POLICY,
): 'healthy' | 'low' | 'blocked' | 'disconnected' {
  return assessRoute(result, policy).health;
}

export function isMeaningfullyBetter(
  candidateInput: RouteSampleInput,
  baselineInput: RouteSampleInput,
  policy: RoutePolicy = DEFAULT_ROUTE_POLICY,
): boolean {
  const candidate = assessRoute(candidateInput, policy);
  const baseline = assessRoute(baselineInput, policy);

  if (candidate.health === 'blocked' || candidate.health === 'disconnected') {
    return false;
  }
  if (baseline.health === 'blocked' || baseline.health === 'disconnected') {
    return true;
  }
  if (baseline.health === 'low') {
    const scoreGain = candidate.score - baseline.score >= policy.switchScoreMargin;
    const speedGain = candidate.effective_kbps >= baseline.effective_kbps * 1.1;
    const recovered = candidate.health === 'healthy' && baseline.score < policy.healthyScore;
    return (scoreGain && speedGain) || recovered;
  }
  return (
    candidate.health === 'healthy' &&
    (candidate.score >= baseline.score + policy.switchScoreMargin ||
      candidate.effective_kbps >= baseline.effective_kbps * policy.switchRatio)
  );
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function pendingDecision(
  baselineInput: RouteSampleInput,
  samples: RouteSampleInput[],
  currentInput: RouteSampleInput,
  policy: RoutePolicy = DEFAULT_ROUTE_POLICY,
): { keep: boolean; reason: string } {
  const baseline = assessRoute(baselineInput, policy);
  const current = assessRoute(currentInput, policy);

  if (current.health === 'disconnected') {
    return { keep: false, reason: 'switched node disconnected' };
  }
  if (current.health === 'blocked') {
    return { keep: false, reason: 'switched node did not restore ChatGPT service' };
  }
  if (baseline.health === 'blocked' || baseline.health === 'disconnected') {
    return { keep: true, reason: 'service restored' };
  }

  const measured = samples.filter(Boolean).map((s) => assessRoute(s, policy));
  if (measured.length === 0) {
    return { keep: false, reason: 'no samples collected' };
  }
  const medScore = median(measured.map((m) => m.score));
  const medEffective = median(measured.map((m) => m.effective_kbps));
  let improved = medScore >= baseline.score + 0.05 && medEffective >= baseline.effective_kbps * 0.9;
  if (!improved && medScore >= policy.healthyScore) {
    improved = baseline.score < policy.healthyScore;
  }
  return improved
    ? { keep: true, reason: 'throughput improved' }
    : { keep: false, reason: 'no meaningful improvement' };
}

export function backoffSeconds(failures: number, policy: RoutePolicy = DEFAULT_ROUTE_POLICY): number {
  const seq = policy.recoveryBackoffSeconds;
  const idx = Math.min(Math.max(1, Math.trunc(failures)) - 1, seq.length - 1);
  return seq[idx];
}
