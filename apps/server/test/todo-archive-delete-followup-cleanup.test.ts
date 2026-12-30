import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { type FollowupState, oarSessionFollowup, todo, todoRun } from '../src/db/schema.js';
import { reconcileSupersededFailedTodosOnStartup } from '../src/runtime/tasks/todo-archive-cleanup.js';
import {
  archiveSupersededTodo,
  createTodo,
  deleteTodo,
  setTodoArchived,
} from '../src/runtime/tasks/todos.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function seedFollowup(
  s: TestServer,
  opts: {
    id: string;
    sessionId: string;
    state?: FollowupState;
    clientMessageId?: string;
  },
) {
  const now = Date.now();
  s.db
    .insert(oarSessionFollowup)
    .values({
      id: opts.id,
      sessionId: opts.sessionId,
      teamId: s.team.id,
      machineId: 'machine-cleanup-test',
      clientMessageId: opts.clientMessageId ?? `cm-${opts.id}`,
      text: 'follow up',
      origin: 'owner',
      state: opts.state ?? 'queued_turn',
      targetEpoch: 1,
      userRecordEmitted: 0,
      failureStreak: 0,
      failureCause: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
}

function linkRun(s: TestServer, todoId: string, runId: string) {
  s.db
    .insert(todoRun)
    .values({
      todoId,
      runId,
      createdAt: Date.now(),
    })
    .onConflictDoNothing()
    .run();
}

function makeTodo(s: TestServer, title: string) {
  return createTodo(s.svc, {
    teamId: s.team.id,
    projectId: null,
    title,
    spec: '',
    createdBy: s.user.id,
    ownerId: null,
  });
}

function remainingFollowupIds(s: TestServer): string[] {
  return s.db
    .select({ id: oarSessionFollowup.id })
    .from(oarSessionFollowup)
    .all()
    .map((r) => r.id)
    .sort();
}

describe('todo archive/delete OAR followup cleanup', () => {
  test('archiveSupersededTodo cancels pending followups across latestBuildId and prior todo_run sessions', () => {
    const s = bootServer();
    servers.push(s);
    const oldTodo = makeTodo(s, 'Superseded task');
    const newTodo = makeTodo(s, 'Replacement task');
    const otherTodo = makeTodo(s, 'Unrelated task');

    s.db
      .update(todo)
      .set({ latestBuildId: 'sess-latest', phase: 'failed' })
      .where(eq(todo.id, oldTodo.id))
      .run();
    linkRun(s, oldTodo.id, 'sess-prior');
    linkRun(s, oldTodo.id, 'sess-latest');

    seedFollowup(s, { id: 'f-latest-pending', sessionId: 'sess-latest', state: 'queued_turn' });
    seedFollowup(s, { id: 'f-prior-pending', sessionId: 'sess-prior', state: 'queued_offline' });
    seedFollowup(s, { id: 'f-latest-delivered', sessionId: 'sess-latest', state: 'delivered' });
    seedFollowup(s, { id: 'f-other-pending', sessionId: 'sess-other', state: 'queued_turn' });
    linkRun(s, otherTodo.id, 'sess-other');

    const archived = archiveSupersededTodo(s.svc, oldTodo.id, newTodo.id);
    expect(archived?.archivedAt).not.toBeNull();
    expect(remainingFollowupIds(s)).toEqual(['f-latest-delivered', 'f-other-pending']);
  });

  test('reconcileSupersededFailedTodosOnStartup cancels pending followups for stale superseded todos', () => {
    const s = bootServer();
    servers.push(s);
    const oldTodo = makeTodo(s, 'Stale superseded task');
    const newTodo = makeTodo(s, 'New task');

    s.db
      .update(todo)
      .set({ latestBuildId: 'sess-stale', phase: 'stopped', supersededBy: newTodo.id })
      .where(eq(todo.id, oldTodo.id))
      .run();
    linkRun(s, oldTodo.id, 'sess-stale-prev');

    seedFollowup(s, { id: 'f-stale-1', sessionId: 'sess-stale', state: 'queued_turn' });
    seedFollowup(s, { id: 'f-stale-2', sessionId: 'sess-stale-prev', state: 'queued_turn' });

    const count = reconcileSupersededFailedTodosOnStartup(s.db, Date.now());
    expect(count).toBe(1);
    expect(remainingFollowupIds(s)).toEqual([]);
  });

  test('setTodoArchived cancels pending followups on archived todo and handles sessionless todos', () => {
    const s = bootServer();
    servers.push(s);
    const withSession = makeTodo(s, 'With session');
    const sessionless = makeTodo(s, 'Sessionless');

    s.db.update(todo).set({ latestBuildId: 'sess-arch' }).where(eq(todo.id, withSession.id)).run();
    seedFollowup(s, { id: 'f-arch', sessionId: 'sess-arch', state: 'queued_turn' });

    expect(setTodoArchived(s.svc, withSession.id, true)?.archivedAt).not.toBeNull();
    expect(setTodoArchived(s.svc, sessionless.id, true)?.archivedAt).not.toBeNull();
    expect(remainingFollowupIds(s)).toEqual([]);
  });

  test('deleteTodo cancels pending followups before cascading todo_run deletion', () => {
    const s = bootServer();
    servers.push(s);
    const target = makeTodo(s, 'Delete target');
    const empty = makeTodo(s, 'Empty delete target');

    s.db.update(todo).set({ latestBuildId: 'sess-del-latest' }).where(eq(todo.id, target.id)).run();
    linkRun(s, target.id, 'sess-del-old');
    linkRun(s, target.id, 'sess-del-latest');

    seedFollowup(s, { id: 'f-del-latest', sessionId: 'sess-del-latest', state: 'queued_turn' });
    seedFollowup(s, { id: 'f-del-old', sessionId: 'sess-del-old', state: 'queued_offline' });
    seedFollowup(s, { id: 'f-keep', sessionId: 'sess-unrelated', state: 'queued_turn' });

    expect(deleteTodo(s.svc, target.id)).toBe(true);
    expect(deleteTodo(s.svc, empty.id)).toBe(true);
    expect(remainingFollowupIds(s)).toEqual(['f-keep']);
  });
});
