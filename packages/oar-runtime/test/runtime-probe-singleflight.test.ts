import { afterEach, describe, expect, it, vi } from 'vitest';
import { singleFlightRuntimeProbe } from '../src/runtime-probe-singleflight.js';

describe('singleFlightRuntimeProbe', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces concurrent in-flight probes and isolates by runtime, operation, and scopeKey', async () => {
    const runtimeA = {};
    const runtimeB = {};
    let resolveA!: (value: string) => void;
    let callsA = 0;
    let callsB = 0;
    let callsScoped = 0;

    const p1 = singleFlightRuntimeProbe(runtimeA, 'models', () => {
      callsA += 1;
      return new Promise<string>((resolve) => {
        resolveA = resolve;
      });
    });
    const p2 = singleFlightRuntimeProbe(runtimeA, 'models', async () => {
      callsA += 1;
      return 'should-not-run';
    });
    const pB = singleFlightRuntimeProbe(runtimeB, 'models', async () => {
      callsB += 1;
      return 'from-B';
    });
    const pScoped = singleFlightRuntimeProbe(
      runtimeA,
      'models',
      async () => {
        callsScoped += 1;
        return 'scoped';
      },
      { scopeKey: 'acct-1' },
    );
    const pOtherOp = singleFlightRuntimeProbe(runtimeA, 'status', async () => 'status-ok');

    resolveA('from-A');
    await expect(Promise.all([p1, p2, pB, pScoped, pOtherOp])).resolves.toEqual([
      'from-A',
      'from-A',
      'from-B',
      'scoped',
      'status-ok',
    ]);
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);
    expect(callsScoped).toBe(1);
  });

  it('returns cached result inside coalesceWindowMs and re-runs after expiry or forceRefresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));

    const runtime = {};
    let count = 0;
    const run = async () => {
      count += 1;
      return count;
    };

    await expect(singleFlightRuntimeProbe(runtime, 'models', run)).resolves.toBe(1);
    vi.advanceTimersByTime(199);
    await expect(singleFlightRuntimeProbe(runtime, 'models', run)).resolves.toBe(1);
    expect(count).toBe(1);

    vi.advanceTimersByTime(1);
    await expect(singleFlightRuntimeProbe(runtime, 'models', run)).resolves.toBe(2);
    expect(count).toBe(2);

    await expect(
      singleFlightRuntimeProbe(runtime, 'models', run, { coalesceWindowMs: 500 }),
    ).resolves.toBe(2);
    expect(count).toBe(2);

    await expect(
      singleFlightRuntimeProbe(runtime, 'models', run, { forceRefresh: true }),
    ).resolves.toBe(3);
    expect(count).toBe(3);
  });

  it('propagates synchronous and asynchronous errors and clears inFlight state', async () => {
    const runtime = {};
    await expect(
      singleFlightRuntimeProbe(runtime, 'sync-err', () => {
        throw new Error('sync boom');
      }),
    ).rejects.toThrow('sync boom');

    await expect(
      singleFlightRuntimeProbe(runtime, 'sync-err', async () => 'recovered'),
    ).resolves.toBe('recovered');

    await expect(
      singleFlightRuntimeProbe(runtime, 'async-err', async () => {
        throw new Error('async boom');
      }),
    ).rejects.toThrow('async boom');

    await expect(
      singleFlightRuntimeProbe(runtime, 'async-err', async () => 'after-async-err'),
    ).resolves.toBe('after-async-err');
  });
});
