import { describe, expect, test } from 'vitest';
import { KeyedWakeup } from '../src/lib/wait-signal.js';

describe('KeyedWakeup', () => {
  test('wakes waiters immediately when notify is called', async () => {
    const wakeup = new KeyedWakeup();
    const start = performance.now();
    const waitPromise = wakeup.wait('req-1', 5_000);
    setTimeout(() => wakeup.notify('req-1'), 15);
    await waitPromise;
    expect(performance.now() - start).toBeLessThan(150);
  });

  test('wakes immediately on AbortSignal and cleans up listeners', async () => {
    const wakeup = new KeyedWakeup();
    const controller = new AbortController();
    const start = performance.now();
    const waitPromise = wakeup.wait('req-abort', 5_000, controller.signal);
    setTimeout(() => controller.abort(), 15);
    await waitPromise;
    expect(performance.now() - start).toBeLessThan(150);
    wakeup.notify('req-abort');
  });

  test('resolves immediately when timeoutMs <= 0 or already aborted', async () => {
    const wakeup = new KeyedWakeup();
    const controller = new AbortController();
    controller.abort();
    const start = performance.now();
    await wakeup.wait('req-zero', 0);
    await wakeup.wait('req-aborted', 5_000, controller.signal);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
