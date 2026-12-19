import type { QuotaBlock } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf, oarWorkerTodoSyncDepsOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { switchOarSessionAccount } from '../src/services/machines/machine-accounts.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { repairStrandedWorkerTodos } from '../src/services/tasks/stranded-todo-repair.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const QUOTA: QuotaBlock = {
  providerId: 'antigravity',
  kind: 'quota',
  label: 'Antigravity',
  reason: 'quota exhausted; retry after 1h',
  retryAfterMs: 3_600_000,
};

function world() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner' });
  const events: Array<{ type?: unknown; sessionId?: unknown; runEpoch?: unknown }> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; sessionId?: unknown; runEpoch?: unknown });
    }),
  );
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-parked',
    threadId: 'chief-parked',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
  if (dispatchTool === undefined) throw new Error('dispatch_task missing');
  const dispatch = async (prompt: string) =>
    (await dispatchTool.invoke({ prompt })) as { todoId: string; workerSessionId: string };
  const phaseOf = (todoId: string) =>
    s.db.select({ phase: todo.phase }).from(todo).where(eq(todo.id, todoId)).get()?.phase;
  const sessionOf = (id: string) =>
    s.db.select().from(session).where(eq(session.id, id)).get() as typeof session.$inferSelect;
  return { s, events, dispatch, phaseOf, sessionOf };
}

describe('a quota-parked task keeps waiting for its window', () => {
  test('the end-of-turn parked sync leaves the task building with its wait still armed', async () => {
    const w = world();
    const task = await w.dispatch('parked task');
    w.s.db
      .update(session)
      .set({ status: 'active' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    applyOarQuotaWait(w.s.svc, {
      sessionId: task.workerSessionId,
      teamId: w.s.team.id,
      block: QUOTA,
    });

    await syncOarWorkerTodoStatus(
      oarWorkerTodoSyncDepsOf(w.s.ctx),
      { ...w.sessionOf(task.workerSessionId), kind: 'worker' },
      'rate_limited',
      { fromStatus: 'active' },
    );

    expect(w.phaseOf(task.todoId)).toBe('building');
    expect(quotaWaitForSession(w.s.svc, task.workerSessionId)).not.toBeNull();
  });
});

describe('a task whose worker ended while the sync was lost', () => {
  test('the repair settles it, and a task that ended long ago settles without waking the Coordinator', async () => {
    const w = world();
    const recent = await w.dispatch('ended just now');
    const old = await w.dispatch('ended hours ago');
    const now = Date.now();
    w.s.db
      .update(session)
      .set({ status: 'completed', updatedAt: now - 60_000 })
      .where(eq(session.id, recent.workerSessionId))
      .run();
    w.s.db
      .update(session)
      .set({ status: 'completed', updatedAt: now - 3 * 3_600_000 })
      .where(eq(session.id, old.workerSessionId))
      .run();
    expect(w.phaseOf(recent.todoId)).toBe('building');

    await repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx), now);

    expect(w.phaseOf(recent.todoId)).not.toBe('building');
    expect(w.phaseOf(old.todoId)).not.toBe('building');
  });
});

describe('switching the account of a parked task', () => {
  test('continues that task now on the chosen account', async () => {
    const w = world();
    const task = await w.dispatch('parked task');
    w.s.db
      .update(session)
      .set({ status: 'active' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    applyOarQuotaWait(w.s.svc, {
      sessionId: task.workerSessionId,
      teamId: w.s.team.id,
      block: QUOTA,
    });
    const before = w.sessionOf(task.workerSessionId);
    w.events.length = 0;

    const result = await switchOarSessionAccount(w.s.ctx, {
      teamId: w.s.team.id,
      sessionId: task.workerSessionId,
      accountId: 'acct-other',
    });

    expect(result.restarted).toBe(true);
    const after = w.sessionOf(task.workerSessionId);
    expect(after.runEpoch).toBe(before.runEpoch + 1);
    expect(
      w.events.filter((e) => e.type === 'oar.worker' && e.sessionId === task.workerSessionId),
    ).toHaveLength(1);
    expect(quotaWaitForSession(w.s.svc, task.workerSessionId)).toBeNull();
  });
});
