import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { tokenUsage } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { openMemoryDb } from './test-db.js';

const dirs: string[] = [];
function streamDir(): string {
  const dir = makeTestTempDir('oar-worker-usage-');
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function world() {
  const db = openMemoryDb();
  const seeded = seed(db);
  return { db, teamId: seeded.team.id };
}

interface WorkerScope {
  runtimeSessionId?: string;
  agentPath?: string[];
}

function scopeFields(scope: WorkerScope = {}) {
  return {
    ...(scope.runtimeSessionId !== undefined ? { runtimeSessionId: scope.runtimeSessionId } : {}),
    ...(scope.agentPath !== undefined ? { agentPath: scope.agentPath } : {}),
  };
}

function modelRecord(oarSeq: number, model: string, at = oarSeq + 1, scope: WorkerScope = {}) {
  return {
    oarSeq,
    at,
    kind: 'lifecycle' as const,
    payload: { ...scopeFields(scope), event: 'model', model },
  };
}

function usageRecord(
  oarSeq: number,
  tokens: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
  at = oarSeq + 1,
  options: { scope?: WorkerScope; model?: string } = {},
) {
  return {
    oarSeq,
    at,
    kind: 'usage' as const,
    payload: {
      ...scopeFields(options.scope),
      usage: {
        ...(options.model !== undefined ? { model: options.model } : {}),
        tokens,
      },
    },
  };
}

function usageRows(db: ReturnType<typeof openMemoryDb>, buildId: string) {
  return db
    .select()
    .from(tokenUsage)
    .where(eq(tokenUsage.buildId, buildId))
    .all()
    .sort((left, right) => left.model.localeCompare(right.model));
}

describe('OAR worker usage folding', () => {
  test('worker lifecycle model then cumulative usage writes one token usage row', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(0, 'claude-sonnet-5-5'), usageRecord(1, { input: 1000, output: 200 })],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({
        buildId: session.id,
        model: 'claude-sonnet-5-5',
        input: 1000,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ]);
  });

  test('a later cumulative usage record adds only its delta to the same model row', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(0, 'claude-sonnet-5-5'), usageRecord(1, { input: 1000, output: 200 })],
    });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [usageRecord(2, { input: 1500, output: 300 })],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'claude-sonnet-5-5', input: 1500, output: 300 }),
    ]);
  });

  test('replaying already accepted records does not double count usage', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    const batch = {
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(0, 'claude-sonnet-5-5'), usageRecord(1, { input: 1000, output: 200 })],
    };
    await store.append(batch);

    await expect(store.append(batch)).resolves.toMatchObject({ accepted: 0, duplicates: 2 });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'claude-sonnet-5-5', input: 1000, output: 200 }),
    ]);
  });

  test('coordinator sessions do not write worker token usage rows', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'coordinator', runtime: 'pi' });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(0, 'claude-sonnet-5-5'), usageRecord(1, { input: 1000, output: 200 })],
    });

    expect(usageRows(db, session.id)).toEqual([]);
  });

  test('a restarted store rebuilds the cumulative baseline and adds only the new delta', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const firstOpened = openDbWithHandle(dbPath);
    const teamId = seed(firstOpened.db).team.id;
    const firstStore = new OarStreamStore({ db: firstOpened.db, streamsDir });
    const session = await firstStore.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });
    await firstStore.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(0, 'claude-sonnet-5-5'), usageRecord(1, { input: 1000, output: 200 })],
    });
    firstOpened.close();

    const reopened = openDbWithHandle(dbPath);
    try {
      const restarted = new OarStreamStore({ db: reopened.db, streamsDir });
      await restarted.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [usageRecord(2, { input: 1500, output: 300 })],
      });

      expect(usageRows(reopened.db, session.id)).toEqual([
        expect.objectContaining({ model: 'claude-sonnet-5-5', input: 1500, output: 300 }),
      ]);
    } finally {
      reopened.close();
    }
  });

  test('interleaving cumulative usage scopes keeps independent baselines', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    const rootScope = { runtimeSessionId: 'native-1', agentPath: [] };
    const childScope = { runtimeSessionId: 'native-1', agentPath: ['child'] };

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        usageRecord(0, { input: 20_000, output: 0 }, 1, {
          scope: rootScope,
          model: 'root-model',
        }),
        usageRecord(1, { input: 1_000, output: 0 }, 2, {
          scope: childScope,
          model: 'child-model',
        }),
        usageRecord(2, { input: 25_000, output: 0 }, 3, {
          scope: rootScope,
          model: 'root-model',
        }),
      ],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'child-model', input: 1_000, output: 0 }),
      expect.objectContaining({ model: 'root-model', input: 25_000, output: 0 }),
    ]);
  });

  test('a child-scope lifecycle model does not change later root-scope usage model', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    const rootScope = { runtimeSessionId: 'native-1', agentPath: [] };
    const childScope = { runtimeSessionId: 'native-1', agentPath: ['child'] };

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        modelRecord(0, 'root-model', 1, rootScope),
        usageRecord(1, { input: 1_000, output: 100 }, 2, { scope: rootScope }),
        modelRecord(2, 'child-model', 3, childScope),
        usageRecord(3, { input: 1_500, output: 150 }, 4, { scope: rootScope }),
      ],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'root-model', input: 1_500, output: 150 }),
    ]);
  });

  test('a model in the usage payload is used for that usage row', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [usageRecord(0, { input: 700, output: 20 }, 1, { model: 'payload-model' })],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'payload-model', input: 700, output: 20 }),
    ]);
  });

  test('usage without any model falls back to the session runtime', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [usageRecord(0, { input: 700, output: 20 })],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'antigravity', input: 700, output: 20 }),
    ]);
  });

  test('a mid-session model change writes the next cumulative delta under the new model', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(0, 'claude-sonnet-5-5'), usageRecord(1, { input: 1000, output: 200 })],
    });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [modelRecord(2, 'claude-opus-5'), usageRecord(3, { input: 1500, output: 300 })],
    });

    expect(usageRows(db, session.id)).toEqual([
      expect.objectContaining({ model: 'claude-opus-5', input: 500, output: 100 }),
      expect.objectContaining({ model: 'claude-sonnet-5-5', input: 1000, output: 200 }),
    ]);
  });
});
