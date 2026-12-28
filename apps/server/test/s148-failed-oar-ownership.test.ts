import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, coordinatorInput, dueEvent, session, todo } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { reconcileOpeningWorkerSessions } from '../src/services/oar/oar-worker-todo-sync.js';
import {
  handoffUnclaimedOwnershipWake,
  ownershipHandoffEventId,
  ownershipOf,
  reconcileOwners,
} from '../src/services/system/owner.js';
import { COORDINATOR_TURN_DEADLINE_MS } from '../src/services/system/owner-state.js';
import { listNeedsYou } from '../src/services/tasks/needs-you.js';
import { getTodo } from '../src/services/tasks/todos.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine } from './helpers.js';

registerChiefHarness();

function seedOarOnlyTodo(opts: {
  status: typeof session.$inferSelect.status;
  phase?: typeof todo.$inferSelect.phase;
  updatedAt?: number;
  parentChiefThreadId?: string | null;
}) {
  const suffix = newRecordId(8);
  const todoId = `todo-oar-${suffix}`;
  const sessionId = `oar-worker-${suffix}`;
  const now = nowMs();
  const updatedAt = opts.updatedAt ?? now;
  const machineId = insertMachine(H.s, { name: `runner-${suffix}` });

  H.s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: H.teamId,
      kind: 'worker',
      runtime: 'pi',
      machineId,
      parentChiefThreadId: opts.parentChiefThreadId ?? null,
      status: opts.status,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: updatedAt,
      updatedAt,
      closedAt:
        opts.status === 'failed' || opts.status === 'interrupted' || opts.status === 'disposed'
          ? updatedAt
          : null,
    })
    .run();

  H.s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: H.teamId,
      projectId: H.projectId,
      title: `OAR task ${suffix}`,
      spec: 'Run without a legacy build row.',
      phase: opts.phase ?? 'failed',
      phaseAt: now,
      seqNum: Math.floor(Math.random() * 10_000) + 1000,
      latestBuildId: sessionId,
      v: 1,
    })
    .run();

  return { todoId, sessionId, machineId, now };
}

describe('s148: failedOwnership on OAR worker sessions without a legacy build row', () => {
  test('an opening OAR worker reconciled to failed acquires coordinator ownership and wakes the Coordinator', () => {
    const staleAt = nowMs() - 10 * 60_000;
    const { todoId, sessionId } = seedOarOnlyTodo({
      status: 'opening',
      phase: 'building',
      updatedAt: staleAt,
    });

    const store = new OarStreamStore({
      db: H.s.db,
      streamsDir: join(H.s.reposDir, 'streams'),
      openingTimeoutMs: 60_000,
    });

    reconcileOpeningWorkerSessions({
      db: H.s.db,
      teamId: H.teamId,
      secretBox: H.s.secretBox,
      store,
      hub: H.s.hub,
      machineHub: {
        isConnected: () => false,
        sendToMachine: () => false,
      },
    });

    expect(H.s.db.select().from(build).where(eq(build.id, sessionId)).all()).toEqual([]);

    const row = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
    expect(row.phase).toBe('failed');
    const workKey = `failed:${sessionId}:${row.phaseAt}`;

    expect(ownershipOf(H.s.db, row)).toEqual({
      owner: 'coordinator',
      reason: 'failed',
      workKey,
    });
    expect(getTodo(H.s.svc, todoId)?.owner).toBe('coordinator');

    reconcileOwners(H.s.svc, [todoId]);

    const afterWake = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
    expect(afterWake.lastNotifiedOwner).toBe('coordinator');
    expect(afterWake.lastNotifiedWork).toBe(workKey);
    expect(afterWake.coordinatorTurn).toMatchObject({ workKey });

    const stepId = afterWake.coordinatorTurn!.stepId;
    const wakeInput = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.stepId, stepId))
      .get();
    expect(wakeInput).toBeDefined();
    expect(wakeInput?.content).toContain(`provenance=watch:${todoId}`);
    expect(
      H.s.db
        .select()
        .from(dueEvent)
        .where(eq(dueEvent.id, ownershipHandoffEventId(stepId)))
        .get(),
    ).toBeDefined();
  });

  test('an unclaimed Coordinator wake for a failed OAR-only task hands off to the owner after the deadline', () => {
    const { todoId, sessionId } = seedOarOnlyTodo({
      status: 'failed',
      phase: 'failed',
    });

    reconcileOwners(H.s.svc, [todoId]);
    const claimed = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
    expect(claimed.coordinatorTurn).not.toBeNull();
    const stepId = claimed.coordinatorTurn!.stepId;

    const expiredCreatedAt = nowMs() - COORDINATOR_TURN_DEADLINE_MS - 60_000;
    H.s.db
      .update(coordinatorInput)
      .set({ createdAt: expiredCreatedAt })
      .where(eq(coordinatorInput.stepId, stepId))
      .run();

    const futureNow = nowMs();
    expect(ownershipOf(H.s.db, claimed, futureNow)).toEqual({
      owner: 'owner',
      reason: 'handoff',
      from: 'failed',
      workKey: `failed:${sessionId}:${claimed.phaseAt}:unclaimed`,
    });

    expect(handoffUnclaimedOwnershipWake(H.s.svc, stepId, futureNow)).toBeNull();

    const handedOff = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
    expect(handedOff.lastNotifiedOwner).toBe('owner');
    expect(getTodo(H.s.svc, todoId)).toMatchObject({
      owner: 'owner',
      section: 'failed',
    });

    const needsYou = listNeedsYou(H.s.svc, H.teamId, futureNow);
    expect(
      needsYou.current.some((item) => item.todo.id === todoId && item.reason === 'handoff'),
    ).toBe(true);
  });

  test('settled interrupted and disposed OAR failures claim coordinator ownership while live or parked sessions do not', () => {
    for (const settledStatus of ['failed', 'interrupted', 'disposed'] as const) {
      const { todoId, sessionId } = seedOarOnlyTodo({
        status: settledStatus,
        phase: 'failed',
      });
      const row = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
      expect(ownershipOf(H.s.db, row)).toEqual({
        owner: 'coordinator',
        reason: 'failed',
        workKey: `failed:${sessionId}:${row.phaseAt}`,
      });
    }

    for (const nonFailedStatus of [
      'opening',
      'active',
      'warm_idle',
      'stopping',
      'rate_limited',
      'parked_offline',
      'waiting_question',
      'waiting_approval',
      'completed',
    ] as const) {
      const { todoId } = seedOarOnlyTodo({
        status: nonFailedStatus,
        phase: 'failed',
      });
      const row = H.s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;
      expect(ownershipOf(H.s.db, row)).toBeNull();
    }
  });
});
