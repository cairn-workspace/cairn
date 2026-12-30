import { appendFileSync, existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const written = vi.hoisted(() => ({ bytes: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lengthOf = (data: unknown): number =>
    typeof data === 'string' ? Buffer.byteLength(data) : (data as Uint8Array).byteLength;
  return {
    ...actual,
    writeSync: ((fd: number, data: never, ...rest: never[]) => {
      written.bytes += lengthOf(data);
      return (actual.writeSync as (...args: unknown[]) => number)(fd, data, ...rest);
    }) as typeof actual.writeSync,
    appendFileSync: ((path: string, data: string, options?: never) => {
      written.bytes += lengthOf(data);
      return actual.appendFileSync(path, data, options);
    }) as typeof actual.appendFileSync,
  };
});

const { UnsupportedOptionError } = await import('@botiverse/oar');
const {
  DEFAULT_IDLE_SESSION_TIMEOUT_MS,
  createOarLifecycleStore,
  productionOarLifecycleOptions,
  resolveIdleSessionTimeoutMs,
} = await import('../src/engine/oar/lifecycle-store.js');
const { OarWorkerLifecycle } = await import('../src/engine/oar/worker-lifecycle.js');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function tempHome(): string {
  const dir = makeTestTempDir('oar-spool-');
  dirs.push(dir);
  return dir;
}

function newLifecycle(home: string, sessionId: string) {
  const options = createOarLifecycleStore(home);
  const lifecycle = new OarWorkerLifecycle({
    sessionId,
    handle: { nativeSessionId: 'native-1', dispose: async () => {} },
    persist: options.persist,
    unackedSpool: options.unackedSpoolFor(sessionId),
  });
  return { lifecycle, options };
}

function chatty(at: number) {
  return { at, kind: 'assistant' as const, payload: { text: 'x'.repeat(1500) } };
}

function spoolFiles(home: string): string[] {
  const dir = join(home, 'oar', 'lifecycle');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.includes('.unacked')) : [];
}

describe('OAR unacked spool', () => {
  test('a server outage with a chatty session writes bytes proportional to the events, not their square', () => {
    const home = tempHome();
    const { lifecycle } = newLifecycle(home, 'chatty');
    written.bytes = 0;
    const events = 1500;
    for (let at = 0; at < events; at += 1) lifecycle.enqueue([chatty(at)]);
    const logicalBytes = events * 1600;
    expect(written.bytes).toBeLessThan(logicalBytes * 3);
  });

  test('a restarted runner replays exactly the records past the persisted ack watermark', () => {
    const home = tempHome();
    const first = newLifecycle(home, 'replay');
    for (let at = 0; at < 6; at += 1) first.lifecycle.enqueue([chatty(at)]);
    first.lifecycle.ack(4);

    const restarted = createOarLifecycleStore(home);
    const state = restarted.persistedStateFor('replay');
    expect(state?.lastAckedGlobalSeq).toBe(4);
    const second = new OarWorkerLifecycle({
      sessionId: 'replay',
      handle: { nativeSessionId: 'native-1', dispose: async () => {} },
      lastAckedGlobalSeq: state?.lastAckedGlobalSeq ?? 0,
      unackedBuffer: restarted.unackedBufferFor('replay'),
    });
    expect(second.unackedBuffer.map((record) => record.globalSeq)).toEqual([5, 6]);
  });

  test('a half-written last line from a crash does not lose the records before it', () => {
    const home = tempHome();
    const first = newLifecycle(home, 'torn');
    first.lifecycle.enqueue([chatty(1), chatty(2)]);
    const [name] = spoolFiles(home);
    appendFileSync(join(home, 'oar', 'lifecycle', name ?? ''), '{"runEpoch":1,"glob');
    expect(
      createOarLifecycleStore(home)
        .unackedBufferFor('torn')
        .map((record) => record.globalSeq),
    ).toEqual([1, 2]);
  });

  test('acking everything removes the spool file', () => {
    const home = tempHome();
    const { lifecycle } = newLifecycle(home, 'drained');
    lifecycle.enqueue([chatty(1), chatty(2)]);
    expect(spoolFiles(home)).toHaveLength(1);
    lifecycle.ack(2);
    expect(spoolFiles(home)).toEqual([]);
  });

  test('ending the session removes a spool that still holds unacked records', () => {
    const home = tempHome();
    const { lifecycle } = newLifecycle(home, 'ended');
    lifecycle.enqueue([chatty(1), chatty(2)]);
    lifecycle.ack(1);
    expect(spoolFiles(home)).toHaveLength(1);
    lifecycle.discardUnacked();
    expect(spoolFiles(home)).toEqual([]);
  });

  test('a spool left by an older runner is replayed once, and day-old ones are swept', () => {
    const home = tempHome();
    const dir = join(home, 'oar', 'lifecycle');
    const record = { runEpoch: 1, globalSeq: 7, oarSeq: 6, at: 1, kind: 'assistant', payload: {} };
    createOarLifecycleStore(home).persist({
      sessionId: 'old',
      nativeSessionId: 'n',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 7,
    });
    writeFileSync(join(dir, 'worker-old.unacked.json'), JSON.stringify([record]));
    writeFileSync(join(dir, 'worker-stale.unacked.json'), JSON.stringify([record]));
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(dir, 'worker-stale.unacked.json'), twoDaysAgo, twoDaysAgo);

    const options = createOarLifecycleStore(home);
    expect(spoolFiles(home)).toEqual(['worker-old.unacked.json']);
    expect(options.unackedBufferFor('old')).toHaveLength(1);
    options.unackedSpoolFor('old').trim([]);
    expect(spoolFiles(home)).toEqual([]);
  });

  test('a spool whose session never ended is swept after a day, a fresh one is kept', () => {
    const home = tempHome();
    const orphan = newLifecycle(home, 'orphan');
    orphan.lifecycle.enqueue([chatty(1)]);
    const live = newLifecycle(home, 'live');
    live.lifecycle.enqueue([chatty(1)]);
    const dir = join(home, 'oar', 'lifecycle');
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(dir, 'worker-orphan.unacked.jsonl'), twoDaysAgo, twoDaysAgo);

    createOarLifecycleStore(home);

    expect(spoolFiles(home)).toEqual(['worker-live.unacked.jsonl']);
  });

  test('a crash between the ack and the spool trim hands the restart the acked watermark and oarSeq', () => {
    const home = tempHome();
    const store = createOarLifecycleStore(home);
    let killed = false;
    const failing = new OarWorkerLifecycle({
      sessionId: 'crashy',
      handle: { nativeSessionId: 'native-1', dispose: async () => {} },
      persist: store.persist,
      unackedSpool: {
        ...store.unackedSpoolFor('crashy'),
        trim: (remaining) => {
          if (killed) throw new Error('killed before the trim');
          store.unackedSpoolFor('crashy').trim(remaining);
        },
      },
    });
    failing.enqueue([chatty(1), chatty(2)]);
    killed = true;
    expect(() => failing.ack(2)).toThrow('killed before the trim');

    const restarted = createOarLifecycleStore(home);
    const state = restarted.persistedStateFor('crashy');
    expect(state).toMatchObject({ lastAckedGlobalSeq: 2, nextOarSeq: 2 });
    const second = new OarWorkerLifecycle({
      sessionId: 'crashy',
      handle: { nativeSessionId: 'native-1', dispose: async () => {} },
      initialLastAckedGlobalSeq: state?.lastAckedGlobalSeq ?? 0,
      initialNextOarSeq: state?.nextOarSeq ?? 0,
      unackedBuffer: restarted.unackedBufferFor('crashy'),
    });
    expect(second.unackedBuffer).toEqual([]);
    expect(second.enqueue([chatty(3)])[0]?.oarSeq).toBe(2);
  });

  test('a restart never reuses an oarSeq that is still in the spool', () => {
    const home = tempHome();
    const first = newLifecycle(home, 'stale-snapshot');
    first.lifecycle.enqueue([chatty(1), chatty(2), chatty(3)]);
    first.lifecycle.ack(3);
    first.lifecycle.enqueue([chatty(4), chatty(5)]);

    const restarted = createOarLifecycleStore(home);
    const state = restarted.persistedStateFor('stale-snapshot');
    const second = new OarWorkerLifecycle({
      sessionId: 'stale-snapshot',
      handle: { nativeSessionId: 'native-1', dispose: async () => {} },
      initialLastAckedGlobalSeq: state?.lastAckedGlobalSeq ?? 0,
      initialNextOarSeq: state?.nextOarSeq ?? 0,
      unackedBuffer: restarted.unackedBufferFor('stale-snapshot'),
      unackedSpool: restarted.unackedSpoolFor('stale-snapshot'),
    });
    second.enqueue([chatty(6)]);

    const oarSeqs = restarted.unackedBufferFor('stale-snapshot').map((record) => record.oarSeq);
    expect(oarSeqs).toEqual([3, 4, 5]);
  });

  test('appending after a restart preserves existing jsonl records whether read first or not', () => {
    const home = tempHome();
    const record = (seq: number) => ({
      runEpoch: 1,
      globalSeq: seq,
      oarSeq: seq - 1,
      at: seq,
      kind: 'assistant' as const,
      payload: { seq },
    });

    const first = createOarLifecycleStore(home);
    first.unackedSpoolFor('after-read').append([record(1), record(2), record(3)]);
    first.unackedSpoolFor('cold-append').append([record(1), record(2), record(3)]);

    const restarted = createOarLifecycleStore(home);
    expect(restarted.unackedBufferFor('after-read').map((r) => r.globalSeq)).toEqual([1, 2, 3]);
    restarted.unackedSpoolFor('after-read').append([record(4)]);
    expect(restarted.unackedBufferFor('after-read').map((r) => r.globalSeq)).toEqual([1, 2, 3, 4]);

    restarted.unackedSpoolFor('cold-append').append([record(4)]);
    expect(restarted.unackedBufferFor('cold-append').map((r) => r.globalSeq)).toEqual([1, 2, 3, 4]);
  });

  test('appending after a crash-torn tail or legacy json spool preserves prior valid records', () => {
    const home = tempHome();
    const dir = join(home, 'oar', 'lifecycle');
    const record = (seq: number) => ({
      runEpoch: 1,
      globalSeq: seq,
      oarSeq: seq - 1,
      at: seq,
      kind: 'assistant' as const,
      payload: { seq },
    });

    const first = createOarLifecycleStore(home);
    first.unackedSpoolFor('torn-append').append([record(1), record(2)]);
    appendFileSync(join(dir, 'worker-torn-append.unacked.jsonl'), '{"runEpoch":1,"glob');

    const restarted = createOarLifecycleStore(home);
    restarted.unackedSpoolFor('torn-append').append([record(3)]);
    expect(restarted.unackedBufferFor('torn-append').map((r) => r.globalSeq)).toEqual([1, 2, 3]);

    writeFileSync(join(dir, 'worker-legacy-append.unacked.json'), JSON.stringify([record(7)]));
    const restartedLegacy = createOarLifecycleStore(home);
    restartedLegacy.unackedSpoolFor('legacy-append').append([record(8)]);
    expect(restartedLegacy.unackedBufferFor('legacy-append').map((r) => r.globalSeq)).toEqual([
      7, 8,
    ]);
    expect(existsSync(join(dir, 'worker-legacy-append.unacked.json'))).toBe(false);
  });

  test('persists runtime and accountId and strips refusable options on production reopenSession', async () => {
    const home = tempHome();
    const store = createOarLifecycleStore(home);
    store.persist({
      sessionId: 'sess-meta',
      nativeSessionId: 'nat-1',
      runEpoch: 1,
      lastAckedGlobalSeq: 2,
      nextOarSeq: 3,
      phase: 'disposed',
      cleanupPending: false,
      runtime: 'claude',
      accountId: 'acct-1',
    });
    const restarted = createOarLifecycleStore(home);
    expect(restarted.persistedStateFor('sess-meta')).toMatchObject({
      runtime: 'claude',
      accountId: 'acct-1',
    });
    const prod = productionOarLifecycleOptions(home);
    const seenOpts: Array<Record<string, unknown>> = [];
    const fakeSession = { id: 'nat-1', dispose: async () => {} };
    const droppedParts: unknown[] = [];
    const opened = await prod.reopenSession?.('nat-1', {
      client: {
        probeInstallation: async () => ({
          kind: 'available',
          via: 'executable',
          command: 'claude',
          version: '1',
        }),
        openSession: async (_inst: unknown, opts: Record<string, unknown>) => {
          seenOpts.push({ ...opts });
          if ('endTurnProcessesOnAbort' in opts) {
            throw new UnsupportedOptionError('endTurnProcessesOnAbort', 'refused');
          }
          return fakeSession as never;
        },
      } as never,
      installation: {
        kind: 'available',
        via: 'executable',
        command: 'claude',
        version: '1',
      } as never,
      sessionOptions: { cwd: '/tmp', endTurnProcessesOnAbort: true } as never,
      input: { sessionId: 'sess-meta', runEpoch: 2, prompt: 'hi' } as never,
      onLifecycleDrop: (parts: readonly unknown[]) => droppedParts.push(...parts),
    } as never);
    expect(opened).toBe(fakeSession);
    expect(seenOpts).toHaveLength(2);
    expect(seenOpts[0]?.resume).toBe('nat-1');
    expect(seenOpts[1]?.resume).toBe('nat-1');
    expect('endTurnProcessesOnAbort' in (seenOpts[1] ?? {})).toBe(false);
    expect(droppedParts).toHaveLength(1);
  });
  test('resolveIdleSessionTimeoutMs accepts non-negative integers and falls back to default otherwise', () => {
    expect(resolveIdleSessionTimeoutMs({})).toBe(DEFAULT_IDLE_SESSION_TIMEOUT_MS);
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: '   ' })).toBe(
      DEFAULT_IDLE_SESSION_TIMEOUT_MS,
    );
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: '0' })).toBe(0);
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: ' 45000 ' })).toBe(45000);
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: '-1' })).toBe(
      DEFAULT_IDLE_SESSION_TIMEOUT_MS,
    );
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: '12.5' })).toBe(
      DEFAULT_IDLE_SESSION_TIMEOUT_MS,
    );
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: 'NaN' })).toBe(
      DEFAULT_IDLE_SESSION_TIMEOUT_MS,
    );
  });

  test('persistedStateFor rejects malformed integer fields or unknown phases and accepts valid phases', () => {
    const home = tempHome();
    const store = createOarLifecycleStore(home);
    const dir = join(home, 'oar', 'lifecycle');
    const baseState = {
      sessionId: 'valid-warm',
      nativeSessionId: 'nat-1',
      runEpoch: 1,
      lastAckedGlobalSeq: 2,
      nextOarSeq: 3,
      phase: 'warm_idle' as const,
    };
    store.persist(baseState);
    expect(store.persistedStateFor('valid-warm')).toMatchObject(baseState);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['bad-epoch', { ...baseState, sessionId: 'bad-epoch', runEpoch: 1.5 }],
      ['bad-ack', { ...baseState, sessionId: 'bad-ack', lastAckedGlobalSeq: '2' }],
      ['bad-oar', { ...baseState, sessionId: 'bad-oar', nextOarSeq: null }],
      ['bad-phase', { ...baseState, sessionId: 'bad-phase', phase: 'bogus' }],
    ];
    for (const [id, payload] of invalidCases) {
      writeFileSync(join(dir, `worker-${id}.json`), JSON.stringify(payload));
      expect(store.persistedStateFor(id)).toBeUndefined();
    }
  });

  test('unackedBufferFor drops spool records with non-integer sequence fields', () => {
    const home = tempHome();
    const store = createOarLifecycleStore(home);
    const dir = join(home, 'oar', 'lifecycle');
    const valid = {
      runEpoch: 1,
      globalSeq: 2,
      oarSeq: 1,
      at: 100,
      kind: 'assistant' as const,
      payload: {},
    };
    store.unackedSpoolFor('corrupt-fields').append([valid]);
    const corruptLines = [
      JSON.stringify({ ...valid, runEpoch: '1' }),
      JSON.stringify({ ...valid, globalSeq: 2.5 }),
      JSON.stringify({ ...valid, oarSeq: null }),
    ];
    appendFileSync(
      join(dir, 'worker-corrupt-fields.unacked.jsonl'),
      `${corruptLines.join('\n')}\n`,
    );
    expect(store.unackedBufferFor('corrupt-fields')).toEqual([valid]);
  });

  test('production reopenSession forwards allowRefusedDisallowedTools and retry options', async () => {
    const home = tempHome();
    const prod = productionOarLifecycleOptions(home);
    const fakeSession = { id: 'nat-2', dispose: async () => {} };
    const seenOpts: Array<Record<string, unknown>> = [];
    const sleptMs: number[] = [];
    let attempts = 0;

    const opened = await prod.reopenSession?.('nat-2', {
      client: {
        probeInstallation: async () => ({
          kind: 'available',
          via: 'executable',
          command: 'claude',
          version: '1',
        }),
        openSession: async (_inst: unknown, opts: Record<string, unknown>) => {
          attempts += 1;
          seenOpts.push({ ...opts });
          if (attempts === 1) {
            throw new Error('ECONNRESET');
          }
          if ('disallowedTools' in opts) {
            throw new UnsupportedOptionError('disallowedTools', 'refused');
          }
          return fakeSession as never;
        },
      } as never,
      installation: {
        kind: 'available',
        via: 'executable',
        command: 'claude',
        version: '1',
      } as never,
      sessionOptions: { cwd: '/tmp', disallowedTools: ['Bash'] } as never,
      input: { sessionId: 'sess-retry', runEpoch: 1, prompt: 'hi' } as never,
      allowRefusedDisallowedTools: true,
      retry: {
        maxAttempts: 2,
        retryBaseMs: 7,
        sleep: async (ms: number) => {
          sleptMs.push(ms);
        },
      },
    } as never);

    expect(opened).toBe(fakeSession);
    expect(sleptMs).toEqual([7]);
    expect(seenOpts).toHaveLength(3);
    expect('disallowedTools' in (seenOpts[2] ?? {})).toBe(false);
  });
});
