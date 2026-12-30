import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefThread, coordinatorInput } from '../src/db/schema.js';
import { claimPendingChiefStep } from '../src/services/coordinator/coordinator-steps.js';
import {
  enqueueCoalescedWorkerWake,
  foldWatchWakes,
} from '../src/services/oar/oar-worker-wake-coalesce.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function deps() {
  return {
    db: H.s.db,
    hub: H.s.hub,
    machineHub: H.s.machineHub,
    convHub: H.s.convHub,
    user: H.s.user,
  } as unknown as Parameters<typeof enqueueCoalescedWorkerWake>[0];
}

function stepRowFromInput(row: {
  stepId: string;
  threadId: string;
  content: string;
  createdAt: number;
}) {
  return {
    id: row.stepId,
    buildId: row.threadId,
    kind: 'chief',
    machineId: null,
    status: 'pending',
    archiveStop: null,
    stallState: null,
    sessionId: null,
    checkpointCommit: null,
    claimedAt: null,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    finishedAt: null,
    prompt: row.content,
    turnOrigin: null,
    promptOrigin: null,
    scopeProjectId: H.projectId,
    ownerMessageIds: [],
    ownerSaid: null,
    byPerson: false,
    freshSession: false,
    holdReason: null,
    holdUntil: null,
    holdCount: 0,
    claimCount: 0,
    failureCode: null,
    mcpGrant: null,
    claimedRepo: null,
    claimedRepoId: null,
    targetMachineId: null,
    routedFromMachineId: null,
    routedReason: null,
    createdAt: row.createdAt,
  } as unknown as Parameters<typeof claimPendingChiefStep>[1];
}

function pendingInitialRows(threadId: string) {
  return H.s.db
    .select()
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        eq(coordinatorInput.kind, 'initial'),
        eq(coordinatorInput.state, 'pending'),
      ),
    )
    .all();
}

describe('oar worker wake coalesce', () => {
  test('mid-turn completion is not folded into the already-claimed turn; it queues and coalesces behind it', async () => {
    // Create first wake row (worker A failed) while idle.
    enqueueCoalescedWorkerWake(deps(), H.threadId, {
      todoId: 'todo-a',
      sessionId: 'sess-a',
      status: 'failed',
      body: '[wake:failed]\nprovenance=watch:todo-a\nA failed',
      scopeProjectId: H.projectId,
      createdAt: 10,
    });

    const first = pendingInitialRows(H.threadId);
    expect(first).toHaveLength(1);
    const turn1 = first[0]!;

    // Simulate coordinator claiming turn 1 (mid-flight).
    const claimed = claimPendingChiefStep(H.s.db, stepRowFromInput(turn1), {
      machineId: null,
      model: null,
      mcpGrant: null,
    });
    expect(claimed).not.toBeNull();

    const turn1RowBefore = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, turn1.id))
      .get()!;

    // Worker B completes while turn 1 is mid-flight.
    enqueueCoalescedWorkerWake(deps(), H.threadId, {
      todoId: 'todo-b',
      sessionId: 'sess-b',
      status: 'completed',
      body: 'B completed output',
      scopeProjectId: H.projectId,
      createdAt: 20,
    });

    const turn1RowAfterB = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, turn1.id))
      .get()!;
    // Must NOT be folded into turn 1.
    expect(turn1RowAfterB.content).toBe(turn1RowBefore.content);
    expect(turn1RowAfterB.state).toBe('pending');

    const pendingAfterB = pendingInitialRows(H.threadId);
    expect(pendingAfterB).toHaveLength(2);
    const turn2 = pendingAfterB.find((r) => r.id !== turn1.id)!;
    expect(turn2).toBeTruthy();
    expect(turn2.content).toContain('todo-b');
    expect(turn2.conversationId).toBeNull();

    // Worker C completes while turn 1 is still mid-flight: should fold into turn 2, not turn 1.
    enqueueCoalescedWorkerWake(deps(), H.threadId, {
      todoId: 'todo-c',
      sessionId: 'sess-c',
      status: 'completed',
      body: 'C completed output',
      scopeProjectId: H.projectId,
      createdAt: 30,
    });

    const turn1RowAfterC = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, turn1.id))
      .get()!;
    expect(turn1RowAfterC.content).toBe(turn1RowBefore.content);

    const pendingAfterC = pendingInitialRows(H.threadId);
    expect(pendingAfterC).toHaveLength(2);
    const turn2AfterC = pendingAfterC.find((r) => r.id === turn2.id)!;
    expect(turn2AfterC.content).toContain('todo-b');
    expect(turn2AfterC.content).toContain('todo-c');
  });

  test('after in-flight turn consumes its own input, queued worker wake is next to drain', async () => {
    // Turn 1 (worker A wake) exists and is claimed mid-flight.
    enqueueCoalescedWorkerWake(deps(), H.threadId, {
      todoId: 'todo-a',
      sessionId: 'sess-a',
      status: 'failed',
      body: 'A failed',
      scopeProjectId: H.projectId,
      createdAt: 10,
    });
    const turn1 = pendingInitialRows(H.threadId)[0]!;
    const claimed = claimPendingChiefStep(H.s.db, stepRowFromInput(turn1), {
      machineId: null,
      model: null,
      mcpGrant: null,
    });
    expect(claimed).not.toBeNull();

    // Worker B completes mid-flight.
    enqueueCoalescedWorkerWake(deps(), H.threadId, {
      todoId: 'todo-b',
      sessionId: 'sess-b',
      status: 'completed',
      body: 'B completed output',
      scopeProjectId: H.projectId,
      createdAt: 20,
    });

    // Simulate turn 1 finishing: consume its input.
    const { consumeCoordinatorInput } = await import(
      '../src/services/coordinator/coordinator-inputs.js'
    );
    consumeCoordinatorInput(H.s.db, turn1.id);

    // Next drain head is turn 2 (worker B wake), no owner message needed.
    const pending = pendingInitialRows(H.threadId);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).not.toBe(turn1.id);
    expect(pending[0]!.content).toContain('todo-b');
    expect(pending[0]!.content).toContain('B completed output');
  });

  test('flushes immediately when no sibling workers are active even with positive wakeCoalesceMs', () => {
    const result = enqueueCoalescedWorkerWake({ ...deps(), wakeCoalesceMs: 5_000 }, H.threadId, {
      todoId: 'todo-solo',
      sessionId: 'sess-solo',
      status: 'completed',
      body: 'Solo completed',
      scopeProjectId: H.projectId,
      createdAt: 10,
    });
    expect(result.deferredMs).toBe(0);
    const thread = H.s.db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, H.threadId))
      .get();
    expect(thread?.activeRun?.phase).toBe('chief');
  });
});

test.each([
  ['written now', '[Since your last turn the user wrote to these tasks directly.]'],
  ['stored before the heading was English', '【你上一轮之后，用户直接对这些 thread 说了话】'],
])('the direct message note %s stays above every folded task', (_name, heading) => {
  const wake = (note: string, id: string) =>
    `[wake:settle] provenance=watch:${id}\n${note}provenance=watch:${id} status=completed\n${id} is done`;
  const folded = foldWatchWakes([wake('', 'a'), wake(`${heading}\n- hello\n\n`, 'b')]) ?? '';
  expect(folded.split(heading)).toHaveLength(2);
  expect(folded.indexOf('hello')).toBeLessThan(folded.indexOf('a is done'));
  expect(folded).toContain('b is done');
});
