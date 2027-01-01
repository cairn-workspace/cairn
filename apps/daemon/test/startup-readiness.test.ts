import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStartupReadinessGate,
  DEFAULT_MCP_READINESS_GRACE_MS,
} from '../src/engine/machine-oar-runner/startup-readiness.js';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createStartupReadinessGate', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('defaults to not ready and transitions idempotently on markReady', async () => {
    const gate = createStartupReadinessGate();
    expect(DEFAULT_MCP_READINESS_GRACE_MS).toBe(5_000);
    expect(gate.isReady()).toBe(false);

    const w1 = gate.waitUntilReady();
    const w2 = gate.waitUntilReady();
    gate.markReady();
    expect(gate.isReady()).toBe(true);
    expect(await Promise.all([w1, w2])).toEqual([true, true]);

    gate.markReady();
    expect(gate.isReady()).toBe(true);
    expect(await gate.waitUntilReady()).toBe(true);
  });

  it('honors initiallyReady=true even when abort signal is aborted or timeoutMs is 0', async () => {
    const gate = createStartupReadinessGate({ initiallyReady: true });
    expect(gate.isReady()).toBe(true);

    const ac = new AbortController();
    ac.abort();
    expect(await gate.waitUntilReady({ signal: ac.signal, timeoutMs: 0 })).toBe(true);
  });

  it('waitForGrace returns false immediately when signal is already aborted, even with graceMs=0', async () => {
    const gate = createStartupReadinessGate({ graceMs: 0 });
    const ac = new AbortController();
    ac.abort();
    const idle = deferred<void>();
    expect(await gate.waitForGrace(idle.promise, ac.signal)).toBe(false);
  });

  it('waitForGrace returns true immediately when graceMs is 0 or negative', async () => {
    const idle = deferred<void>();
    const zeroGate = createStartupReadinessGate({ graceMs: 0 });
    const negGate = createStartupReadinessGate({ graceMs: -250 });

    expect(await zeroGate.waitForGrace(idle.promise)).toBe(true);
    expect(await negGate.waitForGrace(idle.promise)).toBe(true);
  });

  it('waitForGrace settles true when idlePromise resolves or rejects before grace timeout', async () => {
    vi.useFakeTimers();
    const gate = createStartupReadinessGate({ graceMs: 1_000 });

    const idleOk = deferred<void>();
    const pOk = gate.waitForGrace(idleOk.promise);
    idleOk.resolve();
    expect(await pOk).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const idleErr = deferred<void>();
    const pErr = gate.waitForGrace(idleErr.promise);
    idleErr.reject(new Error('probe failed'));
    expect(await pErr).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waitForGrace settles true when graceMs timer elapses and floors fractional graceMs', async () => {
    vi.useFakeTimers();
    const gate = createStartupReadinessGate({ graceMs: 50.9 });
    const idle = deferred<void>();
    let settled = false;
    const promise = gate.waitForGrace(idle.promise).then((ok) => {
      settled = true;
      return ok;
    });

    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toBe(true);
  });

  it('waitForGrace settles once on mid-wait abort and ignores later idle resolution', async () => {
    vi.useFakeTimers();
    const gate = createStartupReadinessGate({ graceMs: 2_000 });
    const idle = deferred<void>();
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const promise = gate.waitForGrace(idle.promise, ac.signal);

    ac.abort();
    expect(await promise).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    idle.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('waitUntilReady returns false immediately when signal is already aborted', async () => {
    const gate = createStartupReadinessGate();
    const ac = new AbortController();
    ac.abort();
    expect(await gate.waitUntilReady({ signal: ac.signal })).toBe(false);
  });

  it('waitUntilReady clears timers on markReady and honors timeoutMs=0 and positive timeoutMs', async () => {
    vi.useFakeTimers();
    const gate = createStartupReadinessGate();

    const zeroWait = gate.waitUntilReady({ timeoutMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await zeroWait).toBe(false);

    const shortWait = gate.waitUntilReady({ timeoutMs: 100 });
    const longWait = gate.waitUntilReady({ timeoutMs: 500 });
    expect(vi.getTimerCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(100);
    expect(await shortWait).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    gate.markReady();
    expect(await longWait).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waitUntilReady treats negative timeoutMs as no timeout and waits for markReady', async () => {
    vi.useFakeTimers();
    const gate = createStartupReadinessGate();
    let settled = false;
    const wait = gate.waitUntilReady({ timeoutMs: -1 }).then((ok) => {
      settled = true;
      return ok;
    });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(false);

    gate.markReady();
    expect(await wait).toBe(true);
  });

  it('waitUntilReady settles once on mid-wait abort, cleans up listeners, and keeps other waiters', async () => {
    vi.useFakeTimers();
    const gate = createStartupReadinessGate();
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');

    const abortedWait = gate.waitUntilReady({ signal: ac.signal, timeoutMs: 500 });
    const activeWait = gate.waitUntilReady();

    ac.abort();
    expect(await abortedWait).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    gate.markReady();
    expect(await activeWait).toBe(true);
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });
});
