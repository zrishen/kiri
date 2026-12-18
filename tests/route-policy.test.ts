import { describe, expect, it } from 'vitest';
import {
  assessRoute,
  backoffSeconds,
  DEFAULT_ROUTE_POLICY,
  isMeaningfullyBetter,
  pendingDecision,
  policyFromSettings,
} from '../src/core/route-policy';
import { reloadDecision } from '../src/core/core-refresh';

describe('route-policy and core-refresh', () => {
  it('scores healthy, low, blocked, and disconnected samples accurately', () => {
    const healthy = assessRoute({
      ok: true,
      complete: true,
      chatgpt_ok: true,
      effective_throughput_kbps: 80,
      throughput_kbps: 160,
      first_byte_ms: 300,
      stability: 1,
    });
    expect(healthy.health).toBe('healthy');
    expect(healthy.score).toBeCloseTo(0.985, 3);

    const low = assessRoute({
      ok: true,
      complete: true,
      chatgpt_ok: true,
      effective_throughput_kbps: 10,
      throughput_kbps: 20,
      first_byte_ms: 3500,
      stability: 1,
    });
    expect(low.health).toBe('low');
    expect(low.reasons).toContain('effective_below_floor');
    expect(low.reasons).toContain('body_below_floor');
    expect(low.reasons).toContain('first_byte_above_limit');

    const blocked = assessRoute({ ok: true, complete: true, chatgpt_ok: false, effective_throughput_kbps: 100 });
    expect(blocked.health).toBe('blocked');
    expect(blocked.score).toBe(0);

    const disc = assessRoute({ ok: false, complete: false });
    expect(disc.health).toBe('disconnected');
    expect(disc.score).toBe(0);

    // A failed download/probe reports chatgpt_ok=false as a side effect; it must
    // still be classified as disconnected rather than blocked.
    const discWithFailedChatgpt = assessRoute({ ok: false, complete: false, chatgpt_ok: false });
    expect(discWithFailedChatgpt.health).toBe('disconnected');
    expect(discWithFailedChatgpt.reasons).toEqual(['disconnected']);
  });

  it('enforces switch hysteresis and 2-round pending switch decisions', () => {
    const base = { ok: true, complete: true, chatgpt_ok: true, effective_throughput_kbps: 50, throughput_kbps: 100, first_byte_ms: 400 };
    const slightlyBetter = { ...base, effective_throughput_kbps: 52, throughput_kbps: 104 };
    const muchBetter = { ...base, effective_throughput_kbps: 80, throughput_kbps: 160 };

    expect(isMeaningfullyBetter(slightlyBetter, base)).toBe(false);
    expect(isMeaningfullyBetter(muchBetter, base)).toBe(true);
    expect(isMeaningfullyBetter(base, { ok: false, complete: false })).toBe(true);

    const decision = pendingDecision(base, [muchBetter, muchBetter], muchBetter);
    expect(decision.keep).toBe(true);

    const policy = policyFromSettings({ SakuraRecoveryBackoffSeconds: 60, SakuraRecoveryMaxSeconds: 1800 });
    expect(backoffSeconds(1, policy)).toBe(60);
    expect(backoffSeconds(2, policy)).toBe(120);
    expect(backoffSeconds(99, policy)).toBe(1800);
    expect(backoffSeconds(1, DEFAULT_ROUTE_POLICY)).toBe(60);
  });

  it('allows staged config reload only on fresh degraded/disconnected health with no pending switch', () => {
    const now = Date.now() / 1000;
    const recentIso = new Date(now * 1000 - 30_000).toISOString();
    expect(
      reloadDecision({ last_health: { checked_at: recentIso, health: 'healthy' }, consecutive_below_threshold: 0 }, now)
        .reload,
    ).toBe(false);
    expect(
      reloadDecision({ last_health: { checked_at: recentIso, health: 'disconnected' }, pending_switch: { switched_tag: 'x' } }, now)
        .reload,
    ).toBe(false);
    expect(
      reloadDecision({ last_health: { checked_at: recentIso, health: 'disconnected' } }, now).reload,
    ).toBe(true);
    expect(
      reloadDecision({ last_health: { checked_at: recentIso, health: 'blocked' }, consecutive_below_threshold: 2 }, now)
        .reload,
    ).toBe(true);
  });
});
