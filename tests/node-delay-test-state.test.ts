import { describe, expect, it } from 'vitest';
import {
  applyDelayResults,
  cancelPendingDelayTargets,
  DELAY_CANCELLED_HINT,
  DELAY_QUEUED_HINT,
  isQueuedDelayResult,
  markDelayTargetsTesting,
  mergeCachedNodeDelays,
  queueDelayTargets,
} from '../src/renderer/node-delay-test-state';
import { NodeDelayResult } from '../src/shared/types';

describe('node delay test state', () => {
  it('queues all targets up front, replacing stale cached results', () => {
    const prev: Record<string, NodeDelayResult> = {
      a: { tag: 'a', status: 'ok', delayMs: 120, hint: '上次测试 1', timestamp: 't1' },
      b: { tag: 'b', status: 'timeout', delayMs: null, hint: '节点超时' },
    };
    const next = queueDelayTargets(prev, ['a', 'b', 'c']);

    expect(isQueuedDelayResult(next.a)).toBe(true);
    expect(next.a.delayMs).toBeNull();
    expect(isQueuedDelayResult(next.b)).toBe(true);
    expect(isQueuedDelayResult(next.c)).toBe(true);
    expect(next.a.hint).toBe(DELAY_QUEUED_HINT);
  });

  it('marks only the active chunk as testing and applies its results', () => {
    const queued = queueDelayTargets({}, ['a', 'b', 'c']);
    const testing = markDelayTargetsTesting(queued, ['a', 'b']);

    expect(testing.a.status).toBe('testing');
    expect(testing.b.status).toBe('testing');
    expect(isQueuedDelayResult(testing.c)).toBe(true);

    const applied = applyDelayResults(testing, [
      { tag: 'a', status: 'ok', delayMs: 88, hint: '88 ms', timestamp: 't2' },
      { tag: 'b', status: 'timeout', delayMs: null, hint: '节点超时' },
    ]);

    expect(applied.a).toMatchObject({ status: 'ok', delayMs: 88, timestamp: 't2' });
    expect(applied.b.status).toBe('timeout');
    expect(isQueuedDelayResult(applied.c)).toBe(true);
  });

  it('cancels queued and in-flight targets while keeping finished results', () => {
    const base: Record<string, NodeDelayResult> = {
      a: { tag: 'a', status: 'ok', delayMs: 70, hint: '70 ms', timestamp: 't3' },
    };
    const queued = queueDelayTargets(base, ['b', 'c']);
    const testing = markDelayTargetsTesting(queued, ['b']);
    const cancelled = cancelPendingDelayTargets(testing, ['a', 'b', 'c']);

    expect(cancelled.a).toMatchObject({ status: 'ok', delayMs: 70 });
    expect(cancelled.b).toMatchObject({ status: 'untested', hint: DELAY_CANCELLED_HINT });
    expect(cancelled.c).toMatchObject({ status: 'untested', hint: DELAY_CANCELLED_HINT });
    expect(isQueuedDelayResult(cancelled.c)).toBe(false);
  });

  it('does not let a late cache load overwrite queued or fresh results', () => {
    const prev = queueDelayTargets({}, ['a']);
    const next = mergeCachedNodeDelays(
      prev,
      {
        a: { delayMs: 500, timestamp: 'old', status: 'ok' },
        b: { delayMs: 250, timestamp: 'old', status: 'ok' },
      },
      (timestamp) => `上次测试 ${timestamp}`,
    );

    expect(isQueuedDelayResult(next.a)).toBe(true);
    expect(next.b).toMatchObject({
      status: 'ok',
      delayMs: 250,
      hint: '上次测试 old',
      timestamp: 'old',
    });
  });
});
