import { afterEach, describe, expect, test, vi } from 'vitest';
import { KeyedWakeup } from '../src/lib/wait-signal.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('KeyedWakeup', () => {
  test('blocks until notify is called and wakes immediately', async () => {
    const wakeup = new KeyedWakeup();
    let done = false;
    const waitPromise = wakeup.wait('req-1', 5_000).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    const start = performance.now();
    wakeup.notify('req-1');
    await waitPromise;
    expect(done).toBe(true);
    expect(performance.now() - start).toBeLessThan(100);
  });

  test('wakes all concurrent waiters on notify and preserves others when one aborts', async () => {
    const wakeup = new KeyedWakeup();
    const controller = new AbortController();
    let firstDone = false;
    let secondDone = false;
    const first = wakeup.wait('shared', 5_000, controller.signal).then(() => {
      firstDone = true;
    });
    const second = wakeup.wait('shared', 5_000).then(() => {
      secondDone = true;
    });
    controller.abort();
    await first;
    expect(firstDone).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(secondDone).toBe(false);
    wakeup.notify('shared');
    await second;
    expect(secondDone).toBe(true);
  });

  test('resolves without scheduling a timer when timeoutMs <= 0 or signal is already aborted', async () => {
    vi.useFakeTimers();
    const wakeup = new KeyedWakeup();
    await wakeup.wait('zero', 0);
    expect(vi.getTimerCount()).toBe(0);

    const controller = new AbortController();
    controller.abort();
    await wakeup.wait('aborted', 5_000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);

    let timedOut = false;
    const waiting = wakeup.wait('timer', 100).then(() => {
      timedOut = true;
    });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(timedOut).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    wakeup.notify('nonexistent');
  });
});
