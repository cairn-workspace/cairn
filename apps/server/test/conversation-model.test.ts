import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  setTaskModel,
  setThreadModel,
  taskModel,
  threadModel,
  workerSessionModel,
} from '../src/runtime/conversations/conversation-model.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { bootServer, postProject, seedRoute, seedTaskModel, type TestServer } from './helpers.js';

const RELAY_B = { provider: 'relay-b', modelId: 'm', thinkingLevel: null };

function migrationsBefore(dir: string, tag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const cut = entries.findIndex((entry) => entry.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const kept = entries.slice(0, cut);
  const prior = join(dir, 'prior');
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const entry of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

test('the upgrade moves a Coordinator-picked task model onto the task override', () => {
  const dir = makeTestTempDir('conversation-model-');
  onTestFinished(() => {
    releaseTestTempDir(dir);
  });
  const path = join(dir, 'server.db');
  const source = new Database(path);
  source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
  migrateDatabase(
    drizzle(source, { schema }),
    source,
    migrationsBefore(dir, '0291_conversation_model'),
  );
  source.pragma('foreign_keys = OFF');
  const request = {
    segments: [],
    siblings: [],
    difficulty: null,
    titleSource: 'owner',
    titleSourceRef: null,
  };
  let seq = 1;
  const insertTodo = (id: string, req: unknown, routeOverride: unknown) =>
    source
      .prepare(
        'INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum, request, routeOverride) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        'team-a',
        'project-a',
        id,
        1,
        seq++,
        req === null ? null : JSON.stringify(req),
        routeOverride === null ? null : JSON.stringify(routeOverride),
      );
  insertTodo('picked', { ...request, model: RELAY_B }, { machineId: 'box' });
  insertTodo('picked-bare', { ...request, model: RELAY_B }, null);
  insertTodo('plain', request, null);
  insertTodo('board', null, null);
  source.close();

  const { sqlite } = openDbWithHandle(path);
  try {
    const rows = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, request, routeOverride FROM todo').all() as {
          id: string;
          request: string | null;
          routeOverride: string | null;
        }[]
      ).map((row) => [
        row.id,
        {
          request: row.request === null ? null : JSON.parse(row.request),
          routeOverride: row.routeOverride === null ? null : JSON.parse(row.routeOverride),
        },
      ]),
    );
    expect(rows).toEqual({
      picked: { request, routeOverride: { machineId: 'box', model: RELAY_B } },
      'picked-bare': { request, routeOverride: { model: RELAY_B } },
      plain: { request, routeOverride: null },
      board: { request: null, routeOverride: null },
    });
  } finally {
    sqlite.close();
  }
});

function seedProvider(s: TestServer, providerId: string, modelIds: readonly string[]): void {
  const now = Date.now();
  s.db
    .insert(schema.provider)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId,
      label: providerId,
      baseUrl: `https://${providerId}.example.test/v1`,
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: modelIds.map((id) => ({ id, name: id })),
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function writeWorkerStream(
  homeDir: string,
  sessionId: string,
  records: ReadonlyArray<{ kind: string; payload: unknown }>,
): void {
  const dir = join(homeDir, 'streams');
  mkdirSync(dir, { recursive: true });
  const lines = records.map((record, index) =>
    JSON.stringify({
      v: 1,
      sessionId,
      runEpoch: 1,
      globalSeq: index + 1,
      oarSeq: index,
      at: Date.now(),
      kind: record.kind,
      payload: record.payload,
    }),
  );
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
}

describe('conversation-model service', () => {
  test('threadModel and setThreadModel validate offered models, handle partial profiles, and reset idle session on provider change', () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());

    const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const now = Date.now();
    const threadId = 'thread-conv-model';
    s.db
      .insert(schema.chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Model test',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-initial',
        sessionOpenedAt: now,
        activeRun: null,
      })
      .run();

    const partialThread = s.db
      .select()
      .from(schema.chiefThread)
      .where(eq(schema.chiefThread.id, threadId))
      .get();
    expect(partialThread).toBeDefined();
    if (!partialThread) return;
    expect(threadModel(s.db, s.team.id, partialThread)).toEqual({
      choice: null,
      next: null,
      projectDefault: null,
      fromNextTurn: false,
      out: null,
    });

    seedProvider(s, 'relay-a', ['model-a', 'model-a2']);
    seedProvider(s, 'relay-b', ['model-b']);

    seedRoute(s, 'coordinator', { provider: 'relay-a', modelId: 'model-a' });
    const initialModel = threadModel(s.db, s.team.id, partialThread);
    expect(initialModel.next).toEqual({ provider: 'relay-a', modelId: 'model-a' });
    expect(initialModel.fromNextTurn).toBe(false);

    const deps = { db: s.db, hub: s.hub, user: s.user };
    expect(() =>
      setThreadModel(deps, s.team.id, threadId, {
        provider: 'other-provider',
        modelId: 'model-a',
        thinkingLevel: null,
      }),
    ).toThrow(/not offered by a connected model source/);

    const sameProvider = setThreadModel(deps, s.team.id, threadId, {
      provider: 'relay-a',
      modelId: 'model-a2',
      thinkingLevel: null,
    });
    expect(sameProvider.choice?.modelId).toBe('model-a2');
    expect(
      s.db
        .select({ sessionId: schema.chiefThread.sessionId })
        .from(schema.chiefThread)
        .where(eq(schema.chiefThread.id, threadId))
        .get()?.sessionId,
    ).toBe('sess-initial');

    const switchedProvider = setThreadModel(deps, s.team.id, threadId, {
      provider: 'relay-b',
      modelId: 'model-b',
      thinkingLevel: null,
    });
    expect(switchedProvider.next).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    expect(
      s.db
        .select({ sessionId: schema.chiefThread.sessionId })
        .from(schema.chiefThread)
        .where(eq(schema.chiefThread.id, threadId))
        .get()?.sessionId,
    ).toBe('');

    s.db
      .update(schema.chiefThread)
      .set({ sessionId: 'sess-busy', activeRun: { phase: 'running' } })
      .where(eq(schema.chiefThread.id, threadId))
      .run();
    setThreadModel(deps, s.team.id, threadId, {
      provider: 'relay-a',
      modelId: 'model-a',
      thinkingLevel: null,
    });
    expect(
      s.db
        .select({ sessionId: schema.chiefThread.sessionId })
        .from(schema.chiefThread)
        .where(eq(schema.chiefThread.id, threadId))
        .get()?.sessionId,
    ).toBe('sess-busy');

    const cleared = setThreadModel(deps, s.team.id, threadId, null);
    expect(cleared.choice).toBeNull();

    expect(() => setThreadModel(deps, s.team.id, 'missing-thread', null)).toThrow(/chief thread/);
  });

  test('taskModel and setTaskModel resolve worker usage frames, validate offered models, reject archived tasks, and publish updates', () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const previousHome = process.env.CAIRN_HOME;
    process.env.CAIRN_HOME = s.homeDir;
    onTestFinished(() => {
      if (previousHome === undefined) delete process.env.CAIRN_HOME;
      else process.env.CAIRN_HOME = previousHome;
    });

    seedProvider(s, 'relay-a', ['model-a']);
    seedProvider(s, 'relay-b', ['model-b']);
    seedTaskModel(s, { provider: 'relay-a', modelId: 'model-a' });

    const now = Date.now();
    const projectId = 'proj-conv-model';
    s.db
      .insert(schema.project)
      .values({
        id: projectId,
        name: 'Model project',
        teamId: s.team.id,
      })
      .run();
    const todoId = 'todo-conv-model';
    s.db
      .insert(schema.todo)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Task model check',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: null,
        archivedAt: null,
      })
      .run();

    const idleTaskModel = taskModel(s.db, s.team.id, todoId);
    expect(idleTaskModel.next).toEqual({ provider: 'relay-a', modelId: 'model-a' });
    expect(idleTaskModel.fromNextTurn).toBe(false);

    const deps = { db: s.db, hub: s.hub, user: s.user };
    expect(() =>
      setTaskModel(deps, s.team.id, todoId, {
        provider: 'other-provider',
        modelId: 'model-a',
        thinkingLevel: null,
      }),
    ).toThrow(/not offered by a connected model source/);

    const publishSpy = vi.spyOn(s.hub, 'publishTodoDoc');
    const updated = setTaskModel(deps, s.team.id, todoId, {
      provider: 'relay-b',
      modelId: 'model-b',
      thinkingLevel: null,
    });
    expect(updated.choice?.modelId).toBe('model-b');
    expect(publishSpy).toHaveBeenCalledTimes(1);

    const cleared = setTaskModel(deps, s.team.id, todoId, null);
    expect(cleared.choice).toBeNull();

    const archivedId = 'todo-conv-archived';
    s.db
      .insert(schema.todo)
      .values({
        id: archivedId,
        teamId: s.team.id,
        projectId,
        title: 'Archived task',
        phaseAt: now,
        seqNum: 2,
        archivedAt: now,
      })
      .run();
    expect(() => setTaskModel(deps, s.team.id, archivedId, null)).toThrow(/Unarchive to continue/);

    const workerSessionId = 'ws-conv-model-1';
    s.db
      .insert(schema.session)
      .values({
        id: workerSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'active',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .update(schema.todo)
      .set({ latestBuildId: workerSessionId })
      .where(eq(schema.todo.id, todoId))
      .run();

    writeWorkerStream(s.homeDir, workerSessionId, [
      { kind: 'usage', payload: { model: 'relay-b/model-b' } },
    ]);
    expect(taskModel(s.db, s.team.id, todoId).fromNextTurn).toBe(true);

    writeWorkerStream(s.homeDir, workerSessionId, [
      { kind: 'usage', payload: { model: 'model-a', provider: 'relay-a' } },
    ]);
    expect(taskModel(s.db, s.team.id, todoId).fromNextTurn).toBe(false);

    writeWorkerStream(s.homeDir, workerSessionId, [
      { kind: 'usage', payload: { model: 'model-b', provider: 'relay-b' } },
    ]);
    expect(taskModel(s.db, s.team.id, todoId).fromNextTurn).toBe(true);
  });

  test('workerSessionModel parses ACP wire models into acp:<agentId> provider refs', () => {
    const s = bootServer({});
    onTestFinished(() => s.dispose());
    const now = Date.now();
    const store = oarStreamStoreOf(s.ctx);
    const acpSessionId = 'ws-conv-acp-1';
    s.db
      .insert(schema.session)
      .values({
        id: acpSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'acp',
        status: 'active',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    store.writeSessionMetadata(acpSessionId, { model: 'doubao/doubao-seed-2.0' });
    expect(workerSessionModel(s.db, s.team.id, acpSessionId, store).next).toEqual({
      provider: 'acp:doubao',
      modelId: 'doubao-seed-2.0',
    });

    const plainSessionId = 'ws-conv-plain-1';
    s.db
      .insert(schema.session)
      .values({
        id: plainSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'active',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    store.writeSessionMetadata(plainSessionId, { model: 'doubao-seed-2.0' });
    expect(workerSessionModel(s.db, s.team.id, plainSessionId, store).next).toEqual({
      provider: 'pi',
      modelId: 'doubao-seed-2.0',
    });
  });
});

test('the snapshot says which model each conversation runs on, and changes when the owner picks another', async () => {
  const s = bootServer();
  const team = s.team.id;
  seedProvider(s, 'relay-a', ['m']);
  seedProvider(s, 'relay-b', ['m']);
  seedRoute(s, 'coordinator', { provider: 'relay-a', modelId: 'm' });
  const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, team);
  const projectId = await postProject(s.app, 'Offers');
  s.db
    .insert(schema.chiefThread)
    .values({
      id: 'chief-offers',
      chiefId: chief.id,
      userId: s.user.id,
      teamId: team,
      projectId,
      title: 'Offers',
      createdAt: 1,
      updatedAt: 1,
      sessionId: '',
      sessionOpenedAt: 1,
      activeRun: null,
    })
    .run();
  const modelInSnapshot = async () => {
    const res = await s.app.request(`/api/bootstrap?teamId=${team}`);
    const body = (await res.json()) as {
      chiefThreads: { id: string; conversationModel?: { choice: unknown } }[];
    };
    return body.chiefThreads.find((thread) => thread.id === 'chief-offers')?.conversationModel;
  };
  expect(await modelInSnapshot()).toMatchObject({ choice: null, next: { provider: 'relay-a' } });
  const picked = await s.app.request(`/api/teams/${team}/chief/threads/chief-offers/model`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: RELAY_B }),
  });
  expect(picked.status).toBe(200);
  expect(await modelInSnapshot()).toMatchObject({ choice: RELAY_B, next: { provider: 'relay-b' } });
});
