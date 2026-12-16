import { NodeDelayCache, NodeDelayResult } from '../shared/types';

export const DELAY_QUEUED_HINT = '等待测试…';
export const DELAY_CANCELLED_HINT = '已取消';

export function isQueuedDelayResult(result: NodeDelayResult | undefined): boolean {
  return result?.status === 'untested' && result.hint === DELAY_QUEUED_HINT;
}

export function queueDelayTargets(
  prev: Record<string, NodeDelayResult>,
  tags: string[],
): Record<string, NodeDelayResult> {
  const next = { ...prev };
  for (const tag of tags) {
    next[tag] = { tag, status: 'untested', delayMs: null, hint: DELAY_QUEUED_HINT };
  }
  return next;
}

export function markDelayTargetsTesting(
  prev: Record<string, NodeDelayResult>,
  tags: string[],
): Record<string, NodeDelayResult> {
  const next = { ...prev };
  for (const tag of tags) {
    next[tag] = { tag, status: 'testing', delayMs: null, hint: '测试中…' };
  }
  return next;
}

export function applyDelayResults(
  prev: Record<string, NodeDelayResult>,
  results: NodeDelayResult[],
): Record<string, NodeDelayResult> {
  const next = { ...prev };
  for (const result of results) {
    next[result.tag] = result;
  }
  return next;
}

export function cancelPendingDelayTargets(
  prev: Record<string, NodeDelayResult>,
  tags: string[],
): Record<string, NodeDelayResult> {
  const next = { ...prev };
  for (const tag of tags) {
    const current = next[tag];
    if (!current) continue;
    if (current.status === 'testing' || isQueuedDelayResult(current)) {
      next[tag] = { tag, status: 'untested', delayMs: null, hint: DELAY_CANCELLED_HINT };
    }
  }
  return next;
}

export function mergeCachedNodeDelays(
  prev: Record<string, NodeDelayResult>,
  cache: NodeDelayCache,
  formatHint: (timestamp: string) => string,
): Record<string, NodeDelayResult> {
  const next = { ...prev };
  for (const [tag, entry] of Object.entries(cache)) {
    // Never overwrite existing state: an active test may have queued or
    // completed this node while the cache request was in flight.
    if (next[tag]) continue;
    next[tag] = {
      tag,
      status: 'ok',
      delayMs: entry.delayMs,
      hint: formatHint(entry.timestamp),
      timestamp: entry.timestamp,
    };
  }
  return next;
}
