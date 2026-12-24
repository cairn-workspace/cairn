import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { todoRecordSchema } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER } from '../src/db/client.js';
import { todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer, insertLegacyUserAndTeam, insertMachine, req } from './helpers.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function world() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner' });
  disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-run-history',
    threadId: 'chief-run-history',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const dispatch = tools.find((t) => t.name === 'dispatch_task');
  if (dispatch === undefined) throw new Error('dispatch_task missing');
  return { s, dispatch };
}

async function historyOf(s: ReturnType<typeof bootServer>, todoId: string): Promise<string[]> {
  const res = await req(s.app, 'GET', `/api/todos/${todoId}`);
  expect(res.status).toBe(200);
  return todoRecordSchema.parse(await res.json()).buildHistory.map((run) => run.buildId);
}

describe('a task keeps every worker session it ran', () => {
  test('the Coordinator restarting a task on a new session keeps the earlier session in its history', async () => {
    const { s, dispatch } = world();
    const first = (await dispatch.invoke({ prompt: 'research the doubao CLI' })) as {
      todoId: string;
      workerSessionId: string;
    };
    const again = (await dispatch.invoke({
      todoId: first.todoId,
      prompt: 'pick the research back up',
    })) as { todoId: string; workerSessionId: string };
    expect(again.todoId).toBe(first.todoId);
    expect(again.workerSessionId).not.toBe(first.workerSessionId);

    expect(await historyOf(s, first.todoId)).toEqual([
      first.workerSessionId,
      again.workerSessionId,
    ]);
  });

  test('any write that points the task at another session records it, oldest first', async () => {
    const { s, dispatch } = world();
    const first = (await dispatch.invoke({ prompt: 'ship the login fix' })) as {
      todoId: string;
      workerSessionId: string;
    };
    s.db
      .update(todo)
      .set({ latestBuildId: 'session-retry' })
      .where(eq(todo.id, first.todoId))
      .run();
    s.db
      .update(todo)
      .set({ latestBuildId: first.workerSessionId })
      .where(eq(todo.id, first.todoId))
      .run();

    expect(await historyOf(s, first.todoId)).toEqual([first.workerSessionId, 'session-retry']);
  });
});

function tagBeforeTodoRun(): string {
  const { entries } = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
  ) as { entries: { tag: string }[] };
  const at = entries.findIndex((entry) => entry.tag.endsWith('_todo_run'));
  const previous = entries[at - 1];
  if (at < 1 || previous === undefined) throw new Error('todo_run migration missing from journal');
  return previous.tag;
}

test('upgrading recovers the earlier sessions of a task the Coordinator already restarted', () => {
  const dir = makeTestTempDir('cairn-todo-run-backfill-');
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite = new Database(join(dir, 'server.db'));
  disposables.push(() => sqlite.close());
  migrateUpTo(sqlite, dir, tagBeforeTodoRun());
  insertLegacyUserAndTeam(sqlite, { userId: 'owner', teamId: 'team' });
  sqlite.exec(`
    INSERT INTO project (id, name, teamId) VALUES ('project', 'Cairn', 'team');
    INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum, latestBuildId)
      VALUES ('task-175', 'team', 'project', 'doubao CLI research', 1, 175, 'session-new');
    INSERT INTO chief_thread (id, chiefId, userId, teamId, title, createdAt, updatedAt, sessionId, sessionOpenedAt)
      VALUES ('chief-main', 'chief', 'owner', 'team', 'Coordinator', 1, 1, 'coord', 1);
  `);
  const dispatchCall = sqlite.prepare(
    "INSERT INTO chief_message (id, threadId, role, content, createdAt) VALUES (?, 'chief-main', 'assistant', ?, ?)",
  );
  for (const [sessionId, at] of [
    ['session-old', 1_000],
    ['session-new', 5_000],
  ] as const) {
    dispatchCall.run(
      `dispatch-call-${sessionId}`,
      JSON.stringify({
        kind: 'toolcall',
        call: {
          name: 'dispatch_task',
          result: { todoId: 'task-175', workerSessionId: sessionId },
        },
      }),
      at,
    );
  }

  migrateAll(sqlite);

  expect(
    sqlite
      .prepare("SELECT runId, createdAt FROM todo_run WHERE todoId = 'task-175' ORDER BY createdAt")
      .all(),
  ).toEqual([
    { runId: 'session-old', createdAt: 1_000 },
    { runId: 'session-new', createdAt: 5_000 },
  ]);
});
