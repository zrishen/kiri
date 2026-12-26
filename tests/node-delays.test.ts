import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadNodeDelays, recordNodeDelayResult, recordNodeDelayResultsBatch } from '../src/core/node-delays';
import { NodeDelayResult } from '../src/shared/types';

let root = '';

function resultOf(patch: Partial<NodeDelayResult>): NodeDelayResult {
  return { tag: 'node-a', status: 'ok', delayMs: 120, hint: '', ...patch };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-node-delays-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('node delay cache', () => {
  it('returns empty cache when the file is missing or invalid', () => {
    expect(loadNodeDelays(root)).toEqual({});
    fs.mkdirSync(path.join(root, 'state'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state', 'node-delays.json'), 'not json');
    expect(loadNodeDelays(root)).toEqual({});
  });

  it('records a successful result and reads it back', () => {
    const entry = recordNodeDelayResult(root, resultOf({ delayMs: 88.6 }));
    expect(entry).not.toBeNull();
    expect(entry?.delayMs).toBe(89);
    expect(entry?.status).toBe('ok');
    expect(entry?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/);

    const cache = loadNodeDelays(root);
    expect(cache['node-a']).toEqual(entry);
  });

  it('merges results for different nodes', () => {
    recordNodeDelayResult(root, resultOf({ tag: 'node-a', delayMs: 100 }));
    recordNodeDelayResult(root, resultOf({ tag: 'node-b', delayMs: 250 }));
    const cache = loadNodeDelays(root);
    expect(Object.keys(cache).sort()).toEqual(['node-a', 'node-b']);
    expect(cache['node-a'].delayMs).toBe(100);
    expect(cache['node-b'].delayMs).toBe(250);
  });

  it('does not write or overwrite entries for failed probes', () => {
    recordNodeDelayResult(root, resultOf({ delayMs: 100 }));
    const before = fs.readFileSync(path.join(root, 'state', 'node-delays.json'), 'utf-8');

    for (const status of ['timeout', 'error', 'untested', 'testing'] as const) {
      expect(recordNodeDelayResult(root, resultOf({ status, delayMs: null }))).toBeNull();
      expect(recordNodeDelayResult(root, resultOf({ status, delayMs: 0 }))).toBeNull();
    }

    const after = fs.readFileSync(path.join(root, 'state', 'node-delays.json'), 'utf-8');
    expect(after).toBe(before);
    expect(loadNodeDelays(root)['node-a'].delayMs).toBe(100);
  });

  it('does not create a cache file when every probe fails', () => {
    expect(recordNodeDelayResult(root, resultOf({ status: 'timeout', delayMs: null }))).toBeNull();
    expect(fs.existsSync(path.join(root, 'state', 'node-delays.json'))).toBe(false);
    expect(loadNodeDelays(root)).toEqual({});
  });

  it('drops invalid entries when loading', () => {
    fs.mkdirSync(path.join(root, 'state'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'state', 'node-delays.json'),
      JSON.stringify({
        good: { delayMs: 123, timestamp: '2026-12-11T10:00:00+0800', status: 'ok' },
        noStatus: { delayMs: 99, timestamp: '2026-12-11T10:00:00+0800' },
        badDelay: { delayMs: 'low', timestamp: '2026-12-11T10:00:00+0800', status: 'ok' },
        negative: { delayMs: -5, timestamp: '2026-12-11T10:00:00+0800', status: 'ok' },
        failed: { delayMs: null, timestamp: '2026-12-11T10:00:00+0800', status: 'timeout' },
      }),
    );
    expect(loadNodeDelays(root)).toEqual({
      good: { delayMs: 123, timestamp: '2026-12-11T10:00:00+0800', status: 'ok' },
    });
  });

  it('persists a batch of successful probe results in one atomic write and skips failures', () => {
    const recorded = recordNodeDelayResultsBatch(root, [
      resultOf({ tag: 'node-1', delayMs: 42.4 }),
      resultOf({ tag: 'node-2', status: 'timeout', delayMs: null }),
      resultOf({ tag: 'node-3', delayMs: 95.6 }),
    ]);
    expect(Object.keys(recorded).sort()).toEqual(['node-1', 'node-3']);
    const loaded = loadNodeDelays(root);
    expect(loaded['node-1'].delayMs).toBe(42);
    expect(loaded['node-3'].delayMs).toBe(96);
    expect(loaded['node-2']).toBeUndefined();
  });
});
