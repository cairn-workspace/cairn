import { describe, expect, test, vi } from 'vitest';
import {
  OarWorkerLifecycle,
  type WorkerLifecycleClock,
  type WorkerLifecycleTimer,
} from '../src/lifecycle.js';

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: WorkerLifecycleClock = {
    now: () => now,
    setTimer(delayMs, callback): WorkerLifecycleTimer {
      const id = nextId++;
      timers.set(id, { at: now + delayMs, callback });
      return {
        cancel() {
          timers.delete(id);
        },
      };
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
  };
}

function createHandle(nativeSessionId = 'native-1') {
  let disposeCalls = 0;
  return {
    handle: {
      nativeSessionId,
      async dispose() {
        disposeCalls += 1;
      },
    },
    disposeCalls: () => disposeCalls,
  };
}

function part(at: number) {
  return { at, kind: 'assistant' as const, payload: { text: `tick-${at}` } };
}

describe('OAR session lifecycle', () => {
  test('active -> warm_idle -> reuse keeps the live session and epoch', async () => {
    const fake = createFakeClock();
    const { handle, disposeCalls } = createHandle();
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-1',
      handle,
      keepaliveTtlMs: 1_000,
      clock: fake.clock,
    });

    expect(lifecycle.phase).toBe('active');
    lifecycle.enterWarmIdle();
    expect(lifecycle.phase).toBe('warm_idle');
    lifecycle.reuse();
    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.runEpoch).toBe(1);

    fake.advance(60_000);
    await lifecycle.whenSettled();
    expect(lifecycle.phase).toBe('active');
    expect(disposeCalls()).toBe(0);
  });

  test('warm_idle timeout disposes once and resume reopens the same native session at the same epoch', async () => {
    const fake = createFakeClock();
    const { handle, disposeCalls } = createHandle('native-7');
    const cleanup = vi.fn();
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-7',
      handle,
      keepaliveTtlMs: 500,
      clock: fake.clock,
      cleanupDescendants: cleanup,
      reopen: () => createHandle('native-7').handle,
    });

    lifecycle.enterWarmIdle();
    fake.advance(500);
    expect(lifecycle.phase).toBe('disposed');
    await lifecycle.whenSettled();
    expect(disposeCalls()).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('native-7');

    const resumed = await lifecycle.resume();
    expect(lifecycle.phase).toBe('active');
    expect(resumed.runEpoch).toBe(1);
    expect(resumed.nativeSessionId).toBe('native-7');
  });

  test('dispose -> resume replays only records above the ack watermark', async () => {
    const fake = createFakeClock();
    const { handle } = createHandle('native-9');
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-9',
      handle,
      keepaliveTtlMs: 100,
      clock: fake.clock,
      reopen: () => createHandle('native-9').handle,
    });

    lifecycle.enqueue([part(1)]);
    lifecycle.enqueue([part(2)]);
    lifecycle.ack(1);
    lifecycle.enterWarmIdle();
    fake.advance(100);
    await lifecycle.whenSettled();

    const resumed = await lifecycle.resume();
    expect(resumed.replayed).toMatchObject([{ oarSeq: 1, globalSeq: 2, runEpoch: 1 }]);
    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.runEpoch).toBe(1);
  });
});
