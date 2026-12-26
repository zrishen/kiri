import path from 'node:path';
import { formatLocalIsoTimestamp, readJsonSafe, writeJsonAtomic } from './atomic-fs';
import { NodeDelayCache, NodeDelayCacheEntry, NodeDelayResult } from '../shared/types';

const NODE_DELAYS_FILE = 'node-delays.json';

function isValidEntry(value: unknown): value is NodeDelayCacheEntry {
  if (value === null || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    entry.status === 'ok' &&
    typeof entry.delayMs === 'number' &&
    Number.isFinite(entry.delayMs) &&
    entry.delayMs > 0 &&
    typeof entry.timestamp === 'string' &&
    entry.timestamp.length > 0
  );
}

export function loadNodeDelays(root: string): NodeDelayCache {
  const raw = readJsonSafe<unknown>(path.join(root, 'state', NODE_DELAYS_FILE), {});
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cache: NodeDelayCache = {};
  for (const [tag, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!tag.trim() || !isValidEntry(value)) continue;
    cache[tag] = { delayMs: value.delayMs, timestamp: value.timestamp, status: 'ok' };
  }
  return cache;
}

export function recordNodeDelayResult(root: string, result: NodeDelayResult): NodeDelayCacheEntry | null {
  const recorded = recordNodeDelayResultsBatch(root, [result]);
  return recorded[result.tag] ?? null;
}

export function recordNodeDelayResultsBatch(
  root: string,
  results: NodeDelayResult[],
): Record<string, NodeDelayCacheEntry> {
  const recorded: Record<string, NodeDelayCacheEntry> = {};
  const timestamp = formatLocalIsoTimestamp();
  for (const result of results) {
    if (result.status !== 'ok' || typeof result.delayMs !== 'number' || !Number.isFinite(result.delayMs)) {
      continue;
    }
    if (result.delayMs <= 0 || !result.tag.trim()) continue;
    recorded[result.tag] = {
      delayMs: Math.round(result.delayMs),
      timestamp: result.timestamp || timestamp,
      status: 'ok',
    };
  }
  const keys = Object.keys(recorded);
  if (keys.length === 0) return recorded;
  try {
    const cache = loadNodeDelays(root);
    for (const tag of keys) {
      cache[tag] = recorded[tag];
    }
    writeJsonAtomic(path.join(root, 'state', NODE_DELAYS_FILE), cache);
    return recorded;
  } catch {
    // 缓存写入失败不应影响本次测速结果
    return {};
  }
}
