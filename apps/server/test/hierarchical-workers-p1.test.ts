import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { agentProfile, helperReport, session } from '../src/db/schema.js';
import {
  admitOrQueueHelper,
  canWakeCoordinatorForWorker,
  cascadeStopHelpersForParent,
  computeRunnerHelperLimit,
  dequeueNextHelperForMachine,
  markHelperReportDelivered,
  recordHelperReport,
  upsertAgentProfile,
} from '../src/services/hierarchical-workers.js';
import { bootServer, insertMachine } from './helpers.js';

function createTestEnv() {
  const s = bootServer();
  const machineId = insertMachine(s, { name: 'tw-dev' });
  return { db: s.db, teamId: s.team.id, machineId };
}

function seedWorkerSession(
  env: ReturnType<typeof createTestEnv>,
  id: string,
  status: 'active' | 'completed' = 'active',
) {
  const now = Date.now();
  env.db
    .insert(session)
    .values({
      id,
      teamId: env.teamId,
      kind: 'worker',
      runtime: 'claude',
      runtimeSessionId: null,
      machineId: env.machineId,
      projectId: null,
      parentSessionId: null,
      workspaceMode: null,
      sharedWrite: false,
      queuedAt: null,
      status,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: status === 'completed' ? now : null,
      ship: null,
    })
    .run();
}

describe('hierarchical workers P1: admission, round-robin queue, idempotent reports, cascade stop, wake-up gate', () => {
  test('computeRunnerHelperLimit scales with CPU/RAM and enforces floor of 2', () => {
    const GiB = 1024 ** 3;
    expect(computeRunnerHelperLimit(2, 4 * GiB)).toBe(2);
    expect(computeRunnerHelperLimit(8, 32 * GiB)).toBe(4);
    expect(computeRunnerHelperLimit(16, 12 * GiB)).toBe(6);
    expect(computeRunnerHelperLimit(0, 0)).toBe(2);
  });

  test('enforces depth-1 limit, metered API key gate, and per-runner concurrency queue with round-robin dequeue', () => {
    const env = createTestEnv();
    const { db, teamId, machineId } = env;
    seedWorkerSession(env, 'worker-a');
    seedWorkerSession(env, 'worker-b');

    // Metered API key without approval -> needs_owner
    const meteredDenied = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-a',
      machineId,
      runtime: 'codex',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: true,
      meteredApproved: false,
    });
    expect(meteredDenied).toMatchObject({ outcome: 'rejected', code: 'needs_owner' });

    // First 2 helpers admitted immediately
    const h1 = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-a',
      machineId,
      runtime: 'codex',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
      now: 1000,
    });
    expect(h1.outcome).toBe('admitted');
    if (h1.outcome !== 'admitted') throw new Error('expected admitted');

    // Depth-1 check: helper cannot spawn another helper
    const nested = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: h1.helperSessionId,
      machineId,
      runtime: 'claude',
      workspaceMode: 'own',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
    });
    expect(nested).toMatchObject({ outcome: 'rejected', code: 'depth_limit' });

    const h2 = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-a',
      machineId,
      runtime: 'claude',
      workspaceMode: 'own',
      maxRunningHelpers: 2,
      isMeteredApiKey: true,
      meteredApproved: true,
      now: 1001,
    });
    expect(h2.outcome).toBe('admitted');

    // Next 3 helpers exceed limit 2 -> queued (2 from worker-a, 1 from worker-b)
    const qA1 = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-a',
      machineId,
      runtime: 'opencode',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
      now: 1002,
    });
    const qA2 = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-a',
      machineId,
      runtime: 'opencode',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
      now: 1003,
    });
    const qB1 = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-b',
      machineId,
      runtime: 'pi',
      workspaceMode: 'own',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
      now: 1004,
    });
    expect(qA1).toMatchObject({ outcome: 'queued', position: 1 });
    expect(qA2).toMatchObject({ outcome: 'queued', position: 2 });
    expect(qB1).toMatchObject({ outcome: 'queued', position: 3 });

    // Round-robin dequeue: if worker-a was just served, worker-b gets the next slot instead of starving
    const next1 = dequeueNextHelperForMachine(db, teamId, machineId, 'worker-a', 2000);
    expect(next1?.parentSessionId).toBe('worker-b');
    const next2 = dequeueNextHelperForMachine(db, teamId, machineId, 'worker-b', 2001);
    expect(next2?.parentSessionId).toBe('worker-a');
  });

  test('idempotent helper reports, Coordinator wake-up gate, and cascade stop when parent stops', () => {
    const env = createTestEnv();
    const { db, teamId, machineId } = env;
    seedWorkerSession(env, 'worker-1');

    const admitted = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-1',
      machineId,
      runtime: 'codex',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
    });
    if (admitted.outcome !== 'admitted') throw new Error('expected admitted');

    // Active helper blocks Coordinator wake-up
    expect(canWakeCoordinatorForWorker(db, 'worker-1')).toBe(false);

    // Record turn 1 report (with sharedWrite=true) -> idempotent on duplicate
    const first = recordHelperReport(db, {
      teamId,
      helperSessionId: admitted.helperSessionId,
      parentSessionId: 'worker-1',
      turn: 1,
      outcome: 'completed',
      summary: 'Review done',
      sharedWrite: true,
    });
    expect(first.duplicate).toBe(false);
    expect(first.shouldDeliverToParent).toBe(true);
    expect(first.deliveryState).toBe('pending');

    const dup = recordHelperReport(db, {
      teamId,
      helperSessionId: admitted.helperSessionId,
      parentSessionId: 'worker-1',
      turn: 1,
      outcome: 'completed',
      summary: 'Review done',
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.reportId).toBe(first.reportId);
    expect(dup.shouldDeliverToParent).toBe(false);

    // Helper session marked sharedWrite=1
    const helperRow = db
      .select()
      .from(session)
      .where(eq(session.id, admitted.helperSessionId))
      .get();
    expect(helperRow?.sharedWrite).toBe(true);

    // Mark helper completed, but report still pending -> Coordinator still blocked
    db.update(session)
      .set({ status: 'completed' })
      .where(eq(session.id, admitted.helperSessionId))
      .run();
    expect(canWakeCoordinatorForWorker(db, 'worker-1')).toBe(false);

    // Deliver report -> Coordinator wake-up now allowed
    markHelperReportDelivered(db, first.reportId);
    expect(canWakeCoordinatorForWorker(db, 'worker-1')).toBe(true);

    // Cascade stop: spawn another helper, stop parent -> helper interrupted, late report suppressed
    const h2 = admitOrQueueHelper(db, {
      teamId,
      parentSessionId: 'worker-1',
      machineId,
      runtime: 'claude',
      workspaceMode: 'own',
      maxRunningHelpers: 2,
      isMeteredApiKey: false,
      meteredApproved: false,
    });
    if (h2.outcome !== 'admitted') throw new Error('expected admitted');

    const stopped = cascadeStopHelpersForParent(db, 'worker-1');
    expect(stopped.stoppedHelperIds).toEqual([h2.helperSessionId]);
    db.update(session).set({ status: 'interrupted' }).where(eq(session.id, 'worker-1')).run();

    const late = recordHelperReport(db, {
      teamId,
      helperSessionId: h2.helperSessionId,
      parentSessionId: 'worker-1',
      turn: 1,
      outcome: 'aborted',
      summary: 'Aborted after parent stopped',
    });
    expect(late.deliveryState).toBe('undelivered_parent_stopped');
    expect(late.shouldDeliverToParent).toBe(false);
    const persisted = db
      .select()
      .from(helperReport)
      .where(eq(helperReport.id, late.reportId))
      .get();
    expect(persisted?.deliveryState).toBe('undelivered_parent_stopped');
  });

  test('upserts team-scoped agent_profile rows', () => {
    const env = createTestEnv();
    const { db, teamId } = env;
    const id1 = upsertAgentProfile(db, {
      teamId,
      name: '复审 · Codex',
      runtime: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      notes: '独立代码复审',
      roles: ['helper'],
      meteredApproved: false,
    });
    const id2 = upsertAgentProfile(db, {
      teamId,
      name: '复审 · Codex',
      runtime: 'codex',
      model: 'gpt-5-codex',
      effort: 'medium',
      notes: '独立代码复审（更新）',
      roles: ['worker', 'helper'],
      meteredApproved: true,
    });
    expect(id2).toBe(id1);
    const row = db.select().from(agentProfile).where(eq(agentProfile.id, id1)).get();
    expect(row?.effort).toBe('medium');
    expect(row?.roles).toEqual(['worker', 'helper']);
    expect(row?.meteredApproved).toBe(1);
  });
});
