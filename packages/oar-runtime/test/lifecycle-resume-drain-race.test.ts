import { describe, expect, test } from 'vitest';
import { OarWorkerLifecycle, type WorkerSessionHandle } from '../src/engine/lifecycle.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('OarWorkerLifecycle.resume concurrency and drain race (#5814)', () => {
  test('drain during in-flight resume disposes opened handle, prevents resurrection, and waits for cleanup', async () => {
    const reopenStarted = createDeferred<void>();
    const reopenGate = createDeferred<WorkerSessionHandle>();
    const openedDisposed = { count: 0 };
    const cleanupCalls: string[] = [];

    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-1',
      handle: { nativeSessionId: 'native-1', async dispose() {} },
      cleanupDescendants: (id) => {
        cleanupCalls.push(id);
      },
      reopen: () => {
        reopenStarted.resolve();
        return reopenGate.promise;
      },
    });

    await lifecycle.drain();
    expect(lifecycle.phase).toBe('disposed');

    const resumePromise = lifecycle.resume();
    await reopenStarted.promise;
    let drainSettled = false;
    const drainPromise = lifecycle.drain().then(() => {
      drainSettled = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(drainSettled).toBe(false);

    reopenGate.resolve({
      nativeSessionId: 'native-1',
      async dispose() {
        openedDisposed.count += 1;
      },
    });

    await expect(resumePromise).rejects.toThrow(/drained/i);
    await drainPromise;

    expect(drainSettled).toBe(true);
    expect(lifecycle.phase).toBe('disposed');
    expect(openedDisposed.count).toBe(1);
    expect(cleanupCalls).toEqual(['native-1', 'native-1']);
    expect(lifecycle.snapshot().cleanupPending).toBe(false);
  });

  test('concurrent resume() calls singleflight reopen() and never leak a handle', async () => {
    const reopenGate = createDeferred<WorkerSessionHandle>();
    let reopenCount = 0;
    const disposed: boolean[] = [];

    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-2',
      handle: { nativeSessionId: 'native-2', async dispose() {} },
      reopen: () => {
        const idx = reopenCount;
        reopenCount += 1;
        disposed.push(false);
        return reopenGate.promise.then(() => ({
          nativeSessionId: 'native-2',
          async dispose() {
            disposed[idx] = true;
          },
        }));
      },
    });

    await lifecycle.drain();
    const p1 = lifecycle.resume();
    const p2 = lifecycle.resume();

    reopenGate.resolve({ nativeSessionId: 'native-2', async dispose() {} });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(reopenCount).toBe(1);
    expect(r1).toEqual(r2);
    expect(lifecycle.phase).toBe('active');

    await lifecycle.drain();
    expect(disposed).toEqual([true]);
  });
});
