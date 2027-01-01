import type { QuotaBlock } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/accounts/providers/quota-wait.js';
import { machine, oarSessionFollowup, session, todo } from '../src/db/schema.js';
import {
  moveMachineVendorSessions,
  switchOarSessionAccount,
} from '../src/machines/machine-accounts.js';
import { oarWorkerDispatchOf, oarWorkerTodoSyncDepsOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { handoffOarSession } from '../src/runtime/oar/oar-session-handoff.js';
import { oarHandoffDepsOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { syncOarWorkerTodoStatus } from '../src/runtime/oar/oar-worker-todo-sync.js';
import { resumeRelayedFollowupsOnTerminalStatus } from '../src/runtime/oar/worker-dispatch-followup-relay.js';
import { repairStrandedWorkerTodos } from '../src/runtime/tasks/stranded-todo-repair.js';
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
  let unsubscribeMachine: (() => void) | null = null;
  const reconnect = () => {
    if (unsubscribeMachine !== null) return;
    unsubscribeMachine = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; sessionId?: unknown; runEpoch?: unknown });
    });
  };
  const disconnect = () => {
    unsubscribeMachine?.();
    unsubscribeMachine = null;
  };
  reconnect();
  disposables.push(() => disconnect());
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
  return { s, machineId, events, dispatch, phaseOf, sessionOf, disconnect, reconnect };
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

    expect(w.phaseOf(recent.todoId)).toBe('building');
    expect(w.phaseOf(old.todoId)).toBe('needs_input');
  });
});

describe('a second message after the first used up its retries', () => {
  const REASON = 'the runtime refused to open this session';

  async function failedAgain(streaks: readonly number[]) {
    const w = world();
    const task = await w.dispatch('task that cannot reopen');
    const store = oarWorkerDispatchOf(w.s.ctx).store;
    const { runEpoch } = w.sessionOf(task.workerSessionId);
    await store.appendServerOwned({
      sessionId: task.workerSessionId,
      runEpoch,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'error',
          payload: { code: 'runtime_exit', failure: 'runtime_exited', reason: REASON },
        },
      ],
    });
    w.s.db
      .update(session)
      .set({ status: 'failed' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    const now = Date.now();
    for (const [i, failureStreak] of streaks.entries()) {
      w.s.db
        .insert(oarSessionFollowup)
        .values({
          id: `followup-${i}`,
          sessionId: task.workerSessionId,
          teamId: w.s.team.id,
          machineId: w.machineId,
          clientMessageId: `message-${i}`,
          text: `message ${i}`,
          state: 'resuming',
          targetEpoch: runEpoch,
          failureStreak,
          failureCause: failureStreak > 0 ? `unknown:${REASON}` : null,
          createdAt: now + i,
          updatedAt: now + i,
        })
        .run();
    }
    const settle = async () => {
      const row = w.sessionOf(task.workerSessionId);
      await syncOarWorkerTodoStatus(
        oarWorkerTodoSyncDepsOf(w.s.ctx),
        { ...row, kind: 'worker' },
        'failed',
        { fromStatus: 'opening' },
      );
      await resumeRelayedFollowupsOnTerminalStatus(oarWorkerDispatchOf(w.s.ctx), {
        sessionId: row.id,
        runEpoch: row.runEpoch,
        status: 'failed',
      });
    };
    return { w, task, runEpoch, settle };
  }

  test('the task shows failed instead of running with nothing behind it', async () => {
    const { w, task, runEpoch, settle } = await failedAgain([3, 0]);
    await settle();
    expect(w.sessionOf(task.workerSessionId).runEpoch).toBe(runEpoch);
    expect(w.phaseOf(task.todoId)).toBe('failed');
  });

  test('a message with retries left is still sent again', async () => {
    const { w, task, runEpoch, settle } = await failedAgain([0]);
    await settle();
    expect(w.sessionOf(task.workerSessionId).runEpoch).toBe(runEpoch + 1);
    expect(w.phaseOf(task.todoId)).toBe('building');
  });

  test('the repair settles a task that was already left running', async () => {
    const { w, task } = await failedAgain([4, 1]);
    w.s.db.update(oarSessionFollowup).set({ state: 'queued_offline', targetEpoch: null }).run();
    await repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx), Date.now());
    expect(w.phaseOf(task.todoId)).toBe('failed');
  });

  test('the repair leaves a task whose message still waits for its next try', async () => {
    const { w, task } = await failedAgain([1]);
    w.s.db.update(oarSessionFollowup).set({ state: 'queued_offline', targetEpoch: null }).run();
    await repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx), Date.now());
    expect(w.phaseOf(task.todoId)).toBe('building');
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
  test('restores prior accountId metadata when handoff fails so retrying after runner recovery resumes the task', async () => {
    const w = world();
    const task = await w.dispatch('parked task offline retry');
    const store = oarWorkerDispatchOf(w.s.ctx).store;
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
    const initialMeta = store.readSessionMetadata(task.workerSessionId) ?? {};
    store.writeSessionMetadata(task.workerSessionId, {
      ...initialMeta,
      accountId: 'acct-initial',
    });
    const before = w.sessionOf(task.workerSessionId);
    w.events.length = 0;

    w.disconnect();
    await expect(
      switchOarSessionAccount(w.s.ctx, {
        teamId: w.s.team.id,
        sessionId: task.workerSessionId,
        accountId: 'acct-other',
      }),
    ).rejects.toThrow();
    expect(store.readSessionMetadata(task.workerSessionId)?.accountId).toBe('acct-initial');
    expect(w.sessionOf(task.workerSessionId).status).toBe('rate_limited');

    w.reconnect();
    const retried = await switchOarSessionAccount(w.s.ctx, {
      teamId: w.s.team.id,
      sessionId: task.workerSessionId,
      accountId: 'acct-other',
    });

    expect(retried.restarted).toBe(true);
    const after = w.sessionOf(task.workerSessionId);
    expect(after.runEpoch).toBe(before.runEpoch + 1);
    expect(store.readSessionMetadata(task.workerSessionId)?.accountId).toBe('acct-other');
    expect(
      w.events.filter((e) => e.type === 'oar.worker' && e.sessionId === task.workerSessionId),
    ).toHaveLength(1);
    expect(quotaWaitForSession(w.s.svc, task.workerSessionId)).toBeNull();
  });

  test('moveMachineVendorSessions skips already-matched or failing rate_limited sessions without aborting later ones', async () => {
    const w = world();
    const store = oarWorkerDispatchOf(w.s.ctx).store;
    const alreadyOnTarget = await w.dispatch('already on target');
    const superseded = await w.dispatch('superseded parked task');
    const movable = await w.dispatch('movable parked task');

    const existingCaps = w.s.db
      .select({ capabilities: machine.capabilities })
      .from(machine)
      .where(eq(machine.id, w.machineId))
      .get()?.capabilities;
    w.s.db
      .update(machine)
      .set({
        capabilities: {
          ...(existingCaps ?? {}),
          mcpServers: existingCaps?.mcpServers ?? [],
          skills: existingCaps?.skills ?? [],
          accounts: {
            ...(existingCaps?.accounts ?? {}),
            opencode: {
              activeAccountId: 'acct-2',
              accounts: [
                { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machine.id, w.machineId))
      .run();

    for (const item of [alreadyOnTarget, superseded, movable]) {
      w.s.db
        .update(session)
        .set({ status: 'active', runtime: 'opencode' })
        .where(eq(session.id, item.workerSessionId))
        .run();
      applyOarQuotaWait(w.s.svc, {
        sessionId: item.workerSessionId,
        teamId: w.s.team.id,
        block: QUOTA,
      });
    }

    store.writeSessionMetadata(alreadyOnTarget.workerSessionId, {
      ...(store.readSessionMetadata(alreadyOnTarget.workerSessionId) ?? {}),
      accountId: 'acct-2',
    });
    store.writeSessionMetadata(superseded.workerSessionId, {
      ...(store.readSessionMetadata(superseded.workerSessionId) ?? {}),
      accountId: 'acct-1',
    });
    store.writeSessionMetadata(movable.workerSessionId, {
      ...(store.readSessionMetadata(movable.workerSessionId) ?? {}),
      accountId: 'acct-1',
    });
    w.s.db
      .update(todo)
      .set({ latestBuildId: 'sess-newer-replacement' })
      .where(eq(todo.id, superseded.todoId))
      .run();

    const result = await moveMachineVendorSessions(w.s.ctx, {
      teamId: w.s.team.id,
      machineId: w.machineId,
      vendor: 'opencode',
      sessionIds: [
        alreadyOnTarget.workerSessionId,
        superseded.workerSessionId,
        movable.workerSessionId,
      ],
    });

    expect(result.moved).toEqual([movable.workerSessionId]);
    expect(result.skipped).toEqual([alreadyOnTarget.workerSessionId, superseded.workerSessionId]);
    expect(store.readSessionMetadata(superseded.workerSessionId)?.accountId).toBe('acct-1');
    expect(store.readSessionMetadata(movable.workerSessionId)?.accountId).toBe('acct-2');
  });

  test('does not roll back concurrently resumed session metadata when rate_limited handoff loses CAS (#5994)', async () => {
    const w = world();
    const task = await w.dispatch('parked task concurrent cas');
    const store = oarWorkerDispatchOf(w.s.ctx).store;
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
    const initialMeta = store.readSessionMetadata(task.workerSessionId) ?? {};
    store.writeSessionMetadata(task.workerSessionId, {
      ...initialMeta,
      accountId: 'acct-a',
    });
    const before = w.sessionOf(task.workerSessionId);
    w.events.length = 0;

    const [handoffResult, switchResult] = await Promise.allSettled([
      handoffOarSession(oarHandoffDepsOf(w.s.ctx), {
        sessionId: task.workerSessionId,
        accountId: 'acct-c',
      }),
      switchOarSessionAccount(w.s.ctx, {
        teamId: w.s.team.id,
        sessionId: task.workerSessionId,
        accountId: 'acct-b',
      }),
    ]);

    expect(handoffResult.status).toBe('fulfilled');
    expect(switchResult.status).toBe('rejected');
    const after = w.sessionOf(task.workerSessionId);
    expect(after.status).toBe('opening');
    expect(after.runEpoch).toBe(before.runEpoch + 1);
    expect(store.readSessionMetadata(task.workerSessionId)?.accountId).toBe('acct-c');
  });
});
