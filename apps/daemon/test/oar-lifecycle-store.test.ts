import { appendFileSync, existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';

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

const { createOarLifecycleStore } = await import('../src/runtime/oar/lifecycle-store.js');
const { OarWorkerLifecycle } = await import('../src/runtime/oar/worker-lifecycle.js');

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
});
