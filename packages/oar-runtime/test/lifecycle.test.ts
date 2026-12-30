import { describe, expect, test, vi } from 'vitest';
import { type OarRuntimeSession, OarWorkerControl } from '../src/engine/adapter.js';
import {
  OarWorkerLifecycle,
  type WorkerLifecycleClock,
  type WorkerLifecycleTimer,
  type WorkerPersistedState,
} from '../src/engine/lifecycle.js';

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
    expect(lifecycle.snapshot().cleanupPending).toBe(false);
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
    const persisted: WorkerPersistedState[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-7',
      handle,
      keepaliveTtlMs: 500,
      clock: fake.clock,
      cleanupDescendants: cleanup,
      reopen: () => createHandle('native-7').handle,
      persist: (state) => persisted.push(state),
    });

    lifecycle.enterWarmIdle();
    fake.advance(500);
    expect(lifecycle.phase).toBe('disposed');
    expect(persisted.at(-1)?.cleanupPending).toBe(true);
    await lifecycle.whenSettled();
    expect(persisted.at(-1)?.cleanupPending).toBe(false);
    expect(disposeCalls()).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('native-7');

    await lifecycle.drain();
    expect(disposeCalls()).toBe(1);

    const resumed = await lifecycle.resume();
    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.snapshot().cleanupPending).toBe(false);
    expect(resumed.runEpoch).toBe(1);
    expect(resumed.nativeSessionId).toBe('native-7');

    await lifecycle.drain();
    expect(lifecycle.phase).toBe('disposed');
  });

  test('dispose -> resume replays only records above the ack watermark and never reuses an oarSeq the pump took for trailing frames', async () => {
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
    for (let trailing = 0; trailing < 3; trailing += 1) lifecycle.takeOarSeq();
    lifecycle.ack(1);
    expect(lifecycle.enqueue([part(3)])).toMatchObject([{ oarSeq: 5, globalSeq: 3, runEpoch: 1 }]);

    lifecycle.enterWarmIdle();
    fake.advance(100);
    await lifecycle.whenSettled();

    const resumed = await lifecycle.resume();
    expect(resumed.replayed).toMatchObject([
      { oarSeq: 1, globalSeq: 2, runEpoch: 1 },
      { oarSeq: 5, globalSeq: 3, runEpoch: 1 },
    ]);
    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.runEpoch).toBe(1);
  });

  test('restores disposed and warm_idle initial states and computes nextOarSeq per epoch', async () => {
    const fake = createFakeClock();
    const cleanup = vi.fn();
    const persisted: WorkerPersistedState[] = [];
    const { handle: disposedHandle, disposeCalls: disposedHandleCalls } = createHandle('native-d');

    const restoredDisposed = new OarWorkerLifecycle({
      sessionId: 'session-d',
      handle: disposedHandle,
      initialState: 'disposed',
      initialEpoch: 2,
      unackedBuffer: [
        {
          at: 1,
          kind: 'assistant',
          payload: { text: 'old-epoch' },
          runEpoch: 1,
          oarSeq: 5,
          globalSeq: 1,
        },
        {
          at: 2,
          kind: 'assistant',
          payload: { text: 'cur-epoch' },
          runEpoch: 2,
          oarSeq: 2,
          globalSeq: 2,
        },
      ],
      cleanupDescendants: cleanup,
      persist: (state) => persisted.push(state),
      reopen: () => createHandle('native-d').handle,
    });

    expect(restoredDisposed.snapshot().cleanupPending).toBe(true);
    await restoredDisposed.drain();
    expect(disposedHandleCalls()).toBe(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(restoredDisposed.snapshot().cleanupPending).toBe(false);

    const resumed = await restoredDisposed.resume();
    expect(resumed.runEpoch).toBe(2);
    expect(restoredDisposed.enqueue([part(3)])).toMatchObject([
      { runEpoch: 2, oarSeq: 3, globalSeq: 3 },
    ]);

    const { handle: warmHandle, disposeCalls: warmDisposeCalls } = createHandle('native-w');
    const restoredWarm = new OarWorkerLifecycle({
      sessionId: 'session-w',
      handle: warmHandle,
      initialState: 'warm_idle',
      keepaliveTtlMs: 250,
      clock: fake.clock,
    });
    expect(restoredWarm.phase).toBe('warm_idle');
    expect(restoredWarm.warmIdleSince).toBe(0);
    fake.advance(250);
    await restoredWarm.whenSettled();
    expect(restoredWarm.phase).toBe('disposed');
    expect(warmDisposeCalls()).toBe(1);
  });

  test('does not emit unhandledRejection on keepalive expiry, disposed-restore cleanup, or stopClosed failures while preserving rejection for awaiters', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fake = createFakeClock();
      const lifecycle1 = new OarWorkerLifecycle({
        sessionId: 'session-keepalive-reject',
        handle: {
          nativeSessionId: 'native-k',
          async dispose() {
            throw new Error('dispose ipc broken');
          },
        },
        keepaliveTtlMs: 100,
        clock: fake.clock,
      });
      lifecycle1.enterWarmIdle();
      fake.advance(100);

      const lifecycle2 = new OarWorkerLifecycle({
        sessionId: 'session-disposed-reject',
        handle: createHandle('native-r').handle,
        initialState: 'disposed',
        cleanupDescendants: async () => {
          throw new Error('reaper failed');
        },
      });

      const makeSession = (id: string): OarRuntimeSession => ({
        id,
        rawEvents: () => () => {},
        prompt: async () => ({ kind: 'accepted' }),
        deliver: async () => ({
          landed: 'prompted',
          inputId: 'in-1',
          result: { kind: 'accepted' },
        }),
        abort: async () => {
          throw new Error('abort ipc dead');
        },
        dispose: async () => {
          throw new Error('dispose ipc dead');
        },
      });

      const attachedControl = new OarWorkerControl();
      attachedControl.attach(makeSession('native-c1'));
      attachedControl.stopClosed();

      const deferredControl = new OarWorkerControl();
      deferredControl.stopClosed();
      deferredControl.attach(makeSession('native-c2'));

      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      await expect(lifecycle1.whenSettled()).rejects.toThrow('dispose ipc broken');
      await expect(lifecycle1.drain()).rejects.toThrow('dispose ipc broken');
      await expect(lifecycle2.whenSettled()).rejects.toThrow('reaper failed');
      await expect(attachedControl.abort()).rejects.toThrow('abort ipc dead');
      await expect(deferredControl.dispose()).rejects.toThrow('dispose ipc dead');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('skips constructor cleanupDescendants when initialCleanupPending is false (#5828)', async () => {
    const cleanup = vi.fn();
    const { handle } = createHandle('native-clean');
    const restored = new OarWorkerLifecycle({
      sessionId: 'session-clean',
      handle,
      initialState: 'disposed',
      initialEpoch: 1,
      initialCleanupPending: false,
      cleanupDescendants: cleanup,
    });
    expect(restored.snapshot().cleanupPending).toBe(false);
    await restored.drain();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test('keeps cleanupPending durable when cleanupDescendants fails so restart retries orphan reaper', async () => {
    const persisted: Array<ReturnType<OarWorkerLifecycle['snapshot']>> = [];
    const { handle } = createHandle('native-reaper-fail');
    const firstCleanup = vi.fn(async () => {
      throw new Error('reaper temporary failure');
    });
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-reaper-fail',
      handle,
      cleanupDescendants: firstCleanup,
      persist: (snap) => persisted.push(snap),
    });

    await expect(lifecycle.drain()).rejects.toThrow('reaper temporary failure');
    expect(lifecycle.snapshot().cleanupPending).toBe(true);
    expect(persisted.at(-1)?.cleanupPending).toBe(true);

    const retryCleanup = vi.fn(async () => {});
    const restoredPersisted: Array<ReturnType<OarWorkerLifecycle['snapshot']>> = [];
    const restored = new OarWorkerLifecycle({
      sessionId: 'session-reaper-fail',
      handle: createHandle('native-reaper-fail').handle,
      initialState: 'disposed',
      initialEpoch: persisted.at(-1)?.runEpoch ?? 1,
      initialCleanupPending: persisted.at(-1)?.cleanupPending,
      cleanupDescendants: retryCleanup,
      persist: (snap) => restoredPersisted.push(snap),
    });
    await restored.drain();
    expect(retryCleanup).toHaveBeenCalledWith('native-reaper-fail');
    expect(restored.snapshot().cleanupPending).toBe(false);
    expect(restoredPersisted.at(-1)?.cleanupPending).toBe(false);
  });
});
