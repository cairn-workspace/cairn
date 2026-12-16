import { join } from 'node:path';
import { localCommitIdentity } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { session as sessionTable } from '../src/db/schema.js';
import { bootServer, insertMachine } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

type Rec = {
  oarSeq: number;
  at: number;
  kind: 'assistant' | 'lifecycle' | 'error' | 'user';
  payload: Record<string, unknown>;
};

const assistant = (oarSeq: number, text: string): Rec => ({
  oarSeq,
  at: oarSeq + 10,
  kind: 'assistant',
  payload: { text },
});
const turnEnded = (oarSeq: number, outcome: 'completed' | 'failed'): Rec => ({
  oarSeq,
  at: oarSeq + 10,
  kind: outcome === 'failed' ? 'error' : 'lifecycle',
  payload: { event: 'turn_ended', frameType: 'turn', outcome },
});
const followUp = (oarSeq: number, text: string): Rec => ({
  oarSeq,
  at: oarSeq + 10,
  kind: 'user',
  payload: { text },
});

async function lostActiveWorker(records: Rec[]) {
  const home = makeTestTempDir('terminal-loss-');
  dirs.push(home);
  const opened = openDbWithHandle(join(home, 'server.db'));
  const s = bootServer({ db: opened.db, homeDir: home });
  const machineId = insertMachine(s, { name: 'terminal-loss-runner' });
  const { oarStreamStoreOf } = await import('../src/routes-oar-streams.js');
  const store = oarStreamStoreOf(s.ctx);
  const created = await store.createSession({
    teamId: s.team.id,
    kind: 'worker',
    runtime: 'antigravity',
    machineId,
    runtimeSessionId: 'native-terminal-loss',
  });
  store.writeSessionMetadata(created.id, { prompt: 'open a PR for the fix', projectId: null });
  s.db
    .update(sessionTable)
    .set({ status: 'active', runEpoch: 1 })
    .where(eq(sessionTable.id, created.id))
    .run();
  await store.append({ sessionId: created.id, runEpoch: 1, records });

  type MachineEvent = Parameters<Parameters<typeof s.machineHub.subscribeMachine>[2]>[0];
  const events: MachineEvent[] = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event);
  });
  const { reconcileOarWorkerPresence } = await import('../src/services/oar-worker-dispatch.js');
  reconcileOarWorkerPresence(
    {
      db: s.db,
      machineHub: s.machineHub,
      store,
      teamId: s.team.id,
      secretBox: s.secretBox,
      commitIdentity: localCommitIdentity('Cairn'),
    },
    { machineId, bootId: 'boot-after-lost-terminal', held: [] },
  );
  const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get();
  const dispatches = events.filter((event) => event.type === 'oar.worker');
  const close = () => {
    s.dispose();
    opened.close();
  };
  return { row, dispatches, close };
}

describe('a finished turn whose terminal status never reached the server', () => {
  test('is not re-dispatched when the epoch stream already ended the turn', async () => {
    const { row, dispatches, close } = await lostActiveWorker([
      assistant(0, 'opened PR #42'),
      turnEnded(1, 'completed'),
    ]);
    expect(dispatches).toEqual([]);
    expect(row).toMatchObject({ runEpoch: 1, status: 'interrupted' });
    close();
  });

  test('is not re-dispatched when the turn ended in a provider failure', async () => {
    const { row, dispatches, close } = await lostActiveWorker([
      assistant(0, 'pushed the branch'),
      turnEnded(1, 'failed'),
    ]);
    expect(dispatches).toEqual([]);
    expect(row).toMatchObject({ runEpoch: 1, status: 'interrupted' });
    close();
  });

  test('a turn lost mid-run is still re-dispatched at the next epoch', async () => {
    const { row, dispatches, close } = await lostActiveWorker([assistant(0, 'working on it')]);
    expect(row).toMatchObject({ runEpoch: 2, status: 'opening' });
    expect(dispatches[0]).toMatchObject({ runEpoch: 2 });
    close();
  });

  test('a warm follow-up that started after the turn ended is still re-dispatched', async () => {
    const { row, dispatches, close } = await lostActiveWorker([
      assistant(0, 'first turn done'),
      turnEnded(1, 'completed'),
      followUp(2, 'also update the README'),
      assistant(3, 'editing README'),
    ]);
    expect(row).toMatchObject({ runEpoch: 2, status: 'opening' });
    expect(dispatches[0]).toMatchObject({ runEpoch: 2 });
    close();
  });
});
