import { describe, expect, test, vi } from 'vitest';
import type { OarStreamRecordPart } from '../src/runtime/oar/stream-mapper.js';
import type {
  WorkerLifecycleClock,
  WorkerLifecycleTimer,
  WorkerPersistedState,
  WorkerResumeResult,
} from '../src/runtime/oar/worker-lifecycle.js';
import { OarWorkerLifecycle } from '../src/runtime/oar/worker-lifecycle.js';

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
  const handle = {
    nativeSessionId,
    async dispose() {
      disposeCalls += 1;
    },
  };
  return { handle, disposeCalls: () => disposeCalls };
}

function part(at: number): OarStreamRecordPart {
  return { at, kind: 'assistant', payload: { text: `tick-${at}` } };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

describe('OarWorkerLifecycle', () => {
  test('active -> warm_idle -> follow-up reuse keeps the live session and never disposes', async () => {
    const fake = createFakeClock();
    const { handle, disposeCalls } = createHandle('native-1');
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-1',
      handle,
      keepaliveTtlMs: 1_000,
      clock: fake.clock,
    });

    expect(lifecycle.phase).toBe('active');
    lifecycle.enterWarmIdle();
    expect(lifecycle.phase).toBe('warm_idle');
    expect(lifecycle.warmIdleSince).toBe(0);

    lifecycle.reuse();
    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.runEpoch).toBe(1);
    expect(disposeCalls()).toBe(0);

    // A follow-up consumes the reused session; the cancelled TTL must not fire afterwards.
    const assigned = lifecycle.enqueue([part(1)]);
    expect(assigned).toMatchObject([{ runEpoch: 1, oarSeq: 0, globalSeq: 1 }]);
    fake.advance(60_000);
    await lifecycle.whenSettled();
    expect(lifecycle.phase).toBe('active');
    expect(disposeCalls()).toBe(0);
  });

  test('warm_idle timeout disposes once, runs descendant cleanup once, and persists native id + epoch', async () => {
    const fake = createFakeClock();
    const { handle, disposeCalls } = createHandle('native-7');
    const cleanup = vi.fn();
    const persisted: WorkerPersistedState[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-7',
      handle,
      keepaliveTtlMs: 1_000,
      clock: fake.clock,
      cleanupDescendants: cleanup,
      persist: (state) => persisted.push(state),
    });

    lifecycle.enterWarmIdle();
    fake.advance(999);
    expect(lifecycle.phase).toBe('warm_idle');
    expect(disposeCalls()).toBe(0);

    fake.advance(1);
    expect(lifecycle.phase).toBe('disposed');
    await lifecycle.whenSettled();
    expect(disposeCalls()).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('native-7');
    expect(persisted.at(-1)).toMatchObject({
      sessionId: 'session-7',
      nativeSessionId: 'native-7',
      runEpoch: 1,
    });

    // A second drain is idempotent: dispose and descendant cleanup still run exactly once.
    await lifecycle.drain();
    expect(disposeCalls()).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  test('resume keeps the dispatched epoch, preserves nativeSessionId, continues oarSeq, and replays only unacked records', async () => {
    const fake = createFakeClock();
    const { handle } = createHandle('native-9');
    const reopened: string[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-9',
      handle,
      keepaliveTtlMs: 1_000,
      clock: fake.clock,
      reopen: (nativeSessionId) => {
        reopened.push(nativeSessionId);
        return createHandle(nativeSessionId).handle;
      },
    });

    const epoch1 = lifecycle.enqueue([part(1), part(2), part(3)]);
    expect(epoch1.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [1, 0, 1],
      [1, 1, 2],
      [1, 2, 3],
    ]);

    lifecycle.ack(2);
    expect(lifecycle.unackedBuffer.map((record) => record.globalSeq)).toEqual([3]);
    await lifecycle.drain();

    const resume2 = await lifecycle.resume();
    // Only the server allocates epochs; resume never bumps the epoch itself.
    expect(resume2).toMatchObject({ runEpoch: 1, nativeSessionId: 'native-9' });
    expect(
      resume2.replayed.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq]),
    ).toEqual([[1, 2, 3]]);
    expect(reopened).toEqual(['native-9']);

    // The same epoch keeps counting oarSeq (the server's cursor for epoch 1) while globalSeq stays monotonic.
    const epoch2 = lifecycle.enqueue([part(4)]);
    expect(epoch2.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [1, 3, 4],
    ]);
    lifecycle.ack(3);
    expect(lifecycle.unackedBuffer.map((record) => record.globalSeq)).toEqual([4]);
    await lifecycle.drain();

    const resume3 = await lifecycle.resume();
    expect(resume3).toMatchObject({ runEpoch: 1, nativeSessionId: 'native-9' });
    expect(
      resume3.replayed.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq]),
    ).toEqual([[1, 3, 4]]);
    expect(reopened).toEqual(['native-9', 'native-9']);

    const epoch3 = lifecycle.enqueue([part(5)]);
    expect(epoch3.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [1, 4, 5],
    ]);
    lifecycle.ack(5);
    expect(lifecycle.unackedBuffer).toEqual([]);

    // No loss and no duplication: each record is replayed only while unacked, exactly once.
    const replayed = [
      ...resume2.replayed.map((record) => record.globalSeq),
      ...resume3.replayed.map((record) => record.globalSeq),
    ];
    expect(replayed).toEqual([3, 4]);
    expect(new Set([...epoch1, ...epoch2, ...epoch3].map((record) => record.globalSeq)).size).toBe(
      5,
    );
  });

  test('restart re-entry from persisted disposed state resumes at the persisted epoch without resetting identity', async () => {
    const fake = createFakeClock();
    const { handle } = createHandle('native-stale');
    const reopened: string[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-xyz',
      handle,
      clock: fake.clock,
      initialState: 'disposed',
      initialEpoch: 3,
      initialNativeSessionId: 'native-xyz',
      initialLastAckedGlobalSeq: 42,
      reopen: (nativeSessionId) => {
        reopened.push(nativeSessionId);
        return createHandle(nativeSessionId).handle;
      },
    });

    // The persisted phase/id/epoch/watermark are restored instead of defaulting to epoch 1 / seq 0.
    expect(lifecycle.phase).toBe('disposed');
    expect(lifecycle.runEpoch).toBe(3);
    expect(lifecycle.nativeSessionId).toBe('native-xyz');
    expect(lifecycle.lastAckedGlobalSeq).toBe(42);
    expect(lifecycle.unackedBuffer).toEqual([]);

    // An already-disposed re-entry drains idempotently, then resumes cleanly.
    await lifecycle.drain();
    expect(lifecycle.phase).toBe('disposed');

    const resumed = await lifecycle.resume();
    expect(resumed).toMatchObject({ runEpoch: 3, nativeSessionId: 'native-xyz' });
    expect(resumed.replayed).toEqual([]);
    expect(reopened).toEqual(['native-xyz']);

    // The epoch is unchanged; globalSeq continues past the persisted watermark.
    const assigned = lifecycle.enqueue([part(1)]);
    expect(assigned.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [3, 0, 43],
    ]);
  });

  test('enqueue after every record in an epoch is acked keeps oarSeq monotonic across re-entry', async () => {
    const fake = createFakeClock();
    const first = new OarWorkerLifecycle({
      sessionId: 'session-seq',
      handle: createHandle('native-seq').handle,
      clock: fake.clock,
    });

    const epoch1 = first.enqueue([part(1), part(2)]);
    expect(epoch1.map((record) => record.oarSeq)).toEqual([0, 1]);
    first.ack(2);
    expect(first.unackedBuffer).toEqual([]);

    // The persisted snapshot carries the epoch-local high-water mark even with an empty buffer.
    const persisted = first.snapshot();
    expect(persisted).toMatchObject({ runEpoch: 1, lastAckedGlobalSeq: 2, nextOarSeq: 2 });

    // Daemon restarts into the same epoch with nothing left to replay.
    const restored = new OarWorkerLifecycle({
      sessionId: persisted.sessionId,
      handle: createHandle(persisted.nativeSessionId).handle,
      clock: fake.clock,
      initialEpoch: persisted.runEpoch,
      initialNativeSessionId: persisted.nativeSessionId,
      initialLastAckedGlobalSeq: persisted.lastAckedGlobalSeq,
      initialNextOarSeq: persisted.nextOarSeq,
    });

    expect(restored.phase).toBe('active');
    const next = restored.enqueue([part(3)]);
    // Without the persisted counter this would reuse oarSeq 0 and collide on the server.
    expect(next.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [1, 2, 3],
    ]);
  });

  test('a resume() called synchronously from the disposed listener waits for the real disposal and cleanup', async () => {
    const fake = createFakeClock();
    const events: string[] = [];
    let releaseCleanup = () => {};
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let lifecycle!: OarWorkerLifecycle;
    let resumePromise: Promise<WorkerResumeResult> | undefined;
    let resumeResolved = false;
    let cleanupFinished = false;

    lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-sync',
      handle: createHandle('native-sync').handle,
      clock: fake.clock,
      cleanupDescendants: async () => {
        events.push('cleanup-start');
        await cleanupGate;
        cleanupFinished = true;
        events.push('cleanup-end');
      },
      reopen: (nativeSessionId) => createHandle(nativeSessionId).handle,
      onTransition: (transition) => {
        if (transition.to !== 'disposed') return;
        events.push('transition');
        resumePromise = lifecycle.resume().then((result) => {
          resumeResolved = true;
          return result;
        });
      },
    });

    const draining = lifecycle.drain();
    await flushMicrotasks();
    expect(events).toEqual(['transition', 'cleanup-start']);
    // The old ordering resolved `this.disposal` before emit, so this resume finished while
    // descendant cleanup was still running.
    expect(cleanupFinished).toBe(false);
    expect(resumeResolved).toBe(false);

    releaseCleanup();
    await draining;
    const resumed = await resumePromise;
    expect(resumeResolved).toBe(true);
    expect(resumed).toMatchObject({ runEpoch: 1, nativeSessionId: 'native-sync' });
    expect(events).toEqual(['transition', 'cleanup-start', 'cleanup-end']);
    expect(lifecycle.phase).toBe('active');
  });

  test('a crash after entering disposed leaves a cleanup-pending snapshot, and re-entry still cleans descendants', async () => {
    const persisted: WorkerPersistedState[] = [];
    let releaseCleanup = () => {};
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const first = new OarWorkerLifecycle({
      sessionId: 'session-crash',
      handle: createHandle('native-crash').handle,
      cleanupDescendants: () => cleanupGate,
      persist: (state) => persisted.push(state),
    });

    const draining = first.drain();
    await flushMicrotasks();
    const pending = persisted.at(-1);
    expect(pending).toMatchObject({
      sessionId: 'session-crash',
      nativeSessionId: 'native-crash',
      phase: 'disposed',
      cleanupPending: true,
    });
    // No clean snapshot exists yet: the process would die here with orphans possible.
    expect(persisted.some((state) => state.cleanupPending === false)).toBe(false);

    // Simulate a daemon restart that restores the disposed phase from the pending snapshot.
    const recoveredCleanup = vi.fn();
    const recovered = new OarWorkerLifecycle({
      sessionId: 'session-crash',
      handle: createHandle('native-crash').handle,
      initialState: 'disposed',
      initialNativeSessionId: 'native-crash',
      initialEpoch: pending?.runEpoch ?? 1,
      cleanupDescendants: recoveredCleanup,
    });
    await recovered.whenSettled();
    expect(recoveredCleanup).toHaveBeenCalledTimes(1);
    expect(recoveredCleanup).toHaveBeenCalledWith('native-crash');
    expect(recovered.phase).toBe('disposed');

    releaseCleanup();
    await draining;
    expect(persisted.at(-1)).toMatchObject({ phase: 'disposed', cleanupPending: false });
  });

  test('ack() persists the durable high-water mark so a restart never replays acked records', () => {
    const persisted: WorkerPersistedState[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-ack',
      handle: createHandle('native-ack').handle,
      persist: (state) => persisted.push(state),
    });

    lifecycle.enqueue([part(1), part(2)]);
    expect(persisted).toEqual([]);
    lifecycle.ack(2);

    expect(persisted.at(-1)).toMatchObject({
      sessionId: 'session-ack',
      nativeSessionId: 'native-ack',
      runEpoch: 1,
      lastAckedGlobalSeq: 2,
      nextOarSeq: 2,
      phase: 'active',
      cleanupPending: false,
    });
    expect(lifecycle.unackedBuffer).toEqual([]);
  });

  test('a restored warm-idle worker aligns nativeId with the reused session and persists both phase transitions', async () => {
    const fake = createFakeClock();
    const { handle, disposeCalls } = createHandle('native-fresh');
    const cleanup = vi.fn();
    const persisted: WorkerPersistedState[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'session-warm-restore',
      handle,
      keepaliveTtlMs: 1_000,
      clock: fake.clock,
      initialState: 'warm_idle',
      // The cold-opened handle carries a fresh id; the stale persisted id must not
      // survive reuse into cleanupDescendants or the next snapshot.
      initialNativeSessionId: 'native-stale',
      cleanupDescendants: cleanup,
      persist: (state) => persisted.push(state),
    });

    expect(lifecycle.phase).toBe('warm_idle');
    expect(lifecycle.nativeSessionId).toBe('native-stale');
    expect(persisted).toEqual([]);

    lifecycle.reuse();
    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.nativeSessionId).toBe('native-fresh');
    expect(persisted.at(-1)).toMatchObject({
      phase: 'active',
      nativeSessionId: 'native-fresh',
    });

    lifecycle.enterWarmIdle();
    expect(persisted.at(-1)).toMatchObject({
      phase: 'warm_idle',
      nativeSessionId: 'native-fresh',
    });

    fake.advance(1_000);
    await lifecycle.whenSettled();
    expect(disposeCalls()).toBe(1);
    expect(cleanup).toHaveBeenCalledWith('native-fresh');
    expect(persisted.at(-1)).toMatchObject({
      phase: 'disposed',
      nativeSessionId: 'native-fresh',
      cleanupPending: false,
    });
  });
});
