import { join } from 'node:path';
import { localCommitIdentity } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { session as sessionTable } from '../src/db/schema.js';
import { OAR_OPENING_TIMEOUT_MS } from '../src/services/oar-stream-store.js';
import { reconcileOarWorkerPresence } from '../src/services/oar-worker-dispatch.js';
import { reconcileOpeningWorkerSessions } from '../src/services/oar-worker-todo-sync.js';
import { bootServer, insertMachine } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

async function openingWorkerOlderThanTimeout() {
  const home = makeTestTempDir('opening-held-');
  dirs.push(home);
  const opened = openDbWithHandle(join(home, 'server.db'));
  const s = bootServer({ db: opened.db, homeDir: home });
  const machineId = insertMachine(s, { name: 'draining-runner' });
  const { oarStreamStoreOf } = await import('../src/routes-oar-streams.js');
  const store = oarStreamStoreOf(s.ctx);
  const created = await store.createSession({
    teamId: s.team.id,
    kind: 'worker',
    runtime: 'antigravity',
    machineId,
  });
  store.writeSessionMetadata(created.id, { prompt: 'fix the scroll jump', projectId: null });
  s.db
    .update(sessionTable)
    .set({ updatedAt: Date.now() - OAR_OPENING_TIMEOUT_MS - 15_000 })
    .where(eq(sessionTable.id, created.id))
    .run();
  const deps = {
    db: s.db,
    machineHub: s.machineHub,
    store,
    teamId: s.team.id,
    secretBox: s.secretBox,
    commitIdentity: localCommitIdentity('Cairn'),
  };
  const statusOf = () =>
    s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get()?.status;
  return {
    deps,
    machineId,
    sessionId: created.id,
    statusOf,
    close: () => {
      s.dispose();
      opened.close();
    },
  };
}

test('a start the runner reports holding while it drains for self-update does not time out when the runner swaps', async () => {
  const w = await openingWorkerOlderThanTimeout();
  reconcileOarWorkerPresence(w.deps, {
    machineId: w.machineId,
    bootId: 'boot-before-swap',
    held: [{ sessionId: w.sessionId, runEpoch: 1, phase: 'opening' }],
  });

  reconcileOpeningWorkerSessions(w.deps, { machineId: w.machineId });

  expect(w.statusOf()).toBe('opening');
  w.close();
});

test('a start nobody reports holding still fails after the opening timeout', async () => {
  const w = await openingWorkerOlderThanTimeout();

  reconcileOpeningWorkerSessions(w.deps, { machineId: w.machineId });

  expect(w.statusOf()).toBe('failed');
  w.close();
});
