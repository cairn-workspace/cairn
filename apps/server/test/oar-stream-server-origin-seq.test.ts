import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seed } from '../src/db/seed.js';
import {
  OarStreamStore,
  StreamSequenceConflictError,
  StreamSequenceGapError,
} from '../src/runtime/oar/oar-stream-store.js';
import { openMemoryDb } from './test-db.js';

const dirs: string[] = [];

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-9161-server-seq-'));
  dirs.push(dir);
  const streamsDir = join(dir, 'streams');
  const db = openMemoryDb();
  const { team } = seed(db);
  const store = new OarStreamStore({ db, streamsDir });
  const reopenStore = () => new OarStreamStore({ db, streamsDir });
  return { db, team, store, reopenStore };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('OarStreamStore server-owned records do not consume runner oarSeq (#9161)', () => {
  it('accepts runner next oarSeq after server writes approval/owner records to a running epoch, preserves idempotency and conflict checks, and survives cold reload', async () => {
    const { team, store, reopenStore } = createHarness();
    const session = await store.createSession({
      teamId: team.id,
      kind: 'worker',
      runtime: 'acp',
    });

    const first = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: 100, kind: 'tool', payload: { name: 'workspace_checkout' } },
        { oarSeq: 1, at: 110, kind: 'approval', payload: { stage: 'asked', requestId: 'req-1' } },
      ],
    });
    expect(first.accepted).toBe(2);
    expect(first.lastGlobalSeq).toBe(2);

    const serverWrite = await store.appendServerOwned({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 2,
          at: 120,
          kind: 'approval',
          payload: { stage: 'answered', requestId: 'req-1', answerLabel: 'Allow' },
        },
      ],
    });
    expect(serverWrite.accepted).toBe(1);
    expect(serverWrite.lastGlobalSeq).toBe(3);

    const runnerNext = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [{ oarSeq: 2, at: 130, kind: 'assistant', payload: { text: 'continuing' } }],
    });
    expect(runnerNext.accepted).toBe(1);
    expect(runnerNext.lastGlobalSeq).toBe(4);

    const dup = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [{ oarSeq: 2, at: 130, kind: 'assistant', payload: { text: 'continuing' } }],
    });
    expect(dup.accepted).toBe(0);
    expect(dup.duplicates).toBe(1);
    expect(dup.lastGlobalSeq).toBe(4);

    await expect(
      store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 2, at: 130, kind: 'assistant', payload: { text: 'different' } }],
      }),
    ).rejects.toThrow(StreamSequenceConflictError);

    await expect(
      store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 4, at: 140, kind: 'assistant', payload: { text: 'gap' } }],
      }),
    ).rejects.toThrow(StreamSequenceGapError);

    const reloaded = reopenStore();
    const afterReload = await reloaded.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [{ oarSeq: 3, at: 150, kind: 'assistant', payload: { text: 'after reload' } }],
    });
    expect(afterReload.accepted).toBe(1);
    expect(afterReload.lastGlobalSeq).toBe(5);

    const dupAfterReload = await reloaded.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [{ oarSeq: 2, at: 130, kind: 'assistant', payload: { text: 'continuing' } }],
    });
    expect(dupAfterReload.accepted).toBe(0);
    expect(dupAfterReload.duplicates).toBe(1);

    await expect(
      reloaded.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 2, at: 130, kind: 'assistant', payload: { text: 'mutated' } }],
      }),
    ).rejects.toThrow(StreamSequenceConflictError);

    const all = reloaded.readAll(session.id);
    expect(all.map((r) => r.globalSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(all.map((r) => r.kind)).toEqual([
      'tool',
      'approval',
      'approval',
      'assistant',
      'assistant',
    ]);
  });

  it('tracks epochs that only contain server-owned records in unusedRunEpoch', async () => {
    const { team, store, reopenStore } = createHarness();
    const session = await store.createSession({
      teamId: team.id,
      kind: 'worker',
      runtime: 'acp',
    });

    await store.appendServerOwned({
      sessionId: session.id,
      runEpoch: 1,
      records: [{ oarSeq: 0, at: 100, kind: 'error', payload: { code: 'opening_timeout' } }],
    });

    expect(store.unusedRunEpoch(session.id)).toBe(2);
    expect(reopenStore().unusedRunEpoch(session.id)).toBe(2);
  });
});
