import { join } from 'node:path';
import type { RawEvent, Runtime, Session } from '@cairn/oar-runtime';
import { afterEach, expect, test } from 'vitest';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

/** Announces every open, as each real runtime does: that is the first record of an epoch. */
function announcingRuntime(nativeSessionId: string): Runtime {
  const session: Partial<Session> = {
    id: nativeSessionId,
    rawEvents: (listener) => {
      const opened: Partial<RawEvent> = {
        kind: 'request',
        id: `open-${nativeSessionId}`,
        receivedAt: Date.now(),
        seq: 0,
        sessionId: nativeSessionId,
        agentPath: [],
        body: { kind: 'open', placement: 'auto' },
      };
      listener(opened as RawEvent);
      return () => {};
    },
    dispose: async () => {},
  };
  const runtime: Partial<Runtime> = {
    id: 'antigravity',
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/bin/fake',
      version: '1.0.0',
    }),
    session: async () => session as Session,
  };
  return runtime as Runtime;
}

test('a Coordinator whose very first open was cut off after its first record opens again', async () => {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const beforeCrash = new OarStreamStore({ db: s.db, streamsDir });
  const { session } = await beforeCrash.createSessionIfAbsent({
    teamId: s.team.id,
    kind: 'coordinator',
    runtime: 'antigravity',
    dispatchClientMessageId: 'thread-first-open-crash',
  });
  // The record reached the disk; the server died before it saved anything else about the session.
  await beforeCrash.append({
    sessionId: session.id,
    runEpoch: 1,
    records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { event: 'open_requested' } }],
  });

  const store = new OarStreamStore({ db: s.db, streamsDir });
  const opened = openCoordinatorOarSession({
    sessionId: session.id,
    runtime: 'antigravity',
    registry: createCoordinatorRuntimeRegistry({
      overrides: { antigravity: announcingRuntime('native-after-crash') },
    }),
    store,
    lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    cwd: s.dataDir,
  });
  const stuck = new Promise<'stuck'>((resolve) => setTimeout(() => resolve('stuck'), 3_000));
  const live = await Promise.race([opened, stuck]);
  expect(live).not.toBe('stuck');
  if (live !== 'stuck') disposables.push(() => live.dispose());

  const records = store.readAll(session.id);
  expect(records.map((record) => [record.runEpoch, record.oarSeq])).toEqual([
    [1, 0],
    [2, 0],
  ]);
});
