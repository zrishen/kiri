import { describe, expect, it } from 'vitest';
import { createSerialQueue } from '../src/core/serial-queue';

describe('serial queue', () => {
  it('runs tasks one at a time in submission order', async () => {
    const enqueue = createSerialQueue();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const task = (name: string, delayMs: number) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      events.push(`end:${name}`);
      active -= 1;
      return name.toUpperCase();
    };

    const first = enqueue(task('a', 20));
    const second = enqueue(task('b', 5));
    const third = enqueue(task('c', 1));

    await expect(Promise.all([first, second, third])).resolves.toEqual(['A', 'B', 'C']);
    expect(maxActive).toBe(1);
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  it('keeps processing after a task rejects', async () => {
    const enqueue = createSerialQueue();
    const rejected = enqueue(async () => {
      throw new Error('boom');
    });
    const next = enqueue(async () => 'ok');

    await expect(rejected).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
  });
});
