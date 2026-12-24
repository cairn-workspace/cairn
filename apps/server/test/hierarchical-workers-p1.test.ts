import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { helperReport, session } from '../src/db/schema.js';
import {
  cascadeStopHelpersForParent,
  recordHelperReport,
} from '../src/services/oar/hierarchical-workers.js';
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

describe('hierarchical workers P1: idempotent reports, cascade stop, agent profiles', () => {
  function seedHelperSession(
    env: ReturnType<typeof createTestEnv>,
    id: string,
    parentSessionId: string,
  ) {
    const now = Date.now();
    env.db
      .insert(session)
      .values({
        id,
        teamId: env.teamId,
        kind: 'helper',
        runtime: 'codex',
        runtimeSessionId: null,
        machineId: env.machineId,
        projectId: null,
        parentSessionId,
        workspaceMode: 'shared',
        sharedWrite: false,
        queuedAt: null,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        disposeAfterIdleMs: null,
        dispatchLossCount: 0,
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        ship: null,
      })
      .run();
  }

  test('idempotent helper reports and cascade stop when parent stops', () => {
    const env = createTestEnv();
    const { db, teamId } = env;
    seedWorkerSession(env, 'worker-1');
    seedHelperSession(env, 'helper-1', 'worker-1');

    // Record turn 1 report (with sharedWrite=true) -> idempotent on duplicate
    const first = recordHelperReport(db, {
      teamId,
      helperSessionId: 'helper-1',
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
      helperSessionId: 'helper-1',
      parentSessionId: 'worker-1',
      turn: 1,
      outcome: 'completed',
      summary: 'Review done',
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.reportId).toBe(first.reportId);
    expect(dup.shouldDeliverToParent).toBe(false);

    // Helper session marked sharedWrite=1
    const helperRow = db.select().from(session).where(eq(session.id, 'helper-1')).get();
    expect(helperRow?.sharedWrite).toBe(true);

    // Cascade stop: spawn another helper, stop parent -> helper interrupted, late report suppressed
    seedHelperSession(env, 'helper-2', 'worker-1');

    const stopped = cascadeStopHelpersForParent(db, 'worker-1');
    expect(stopped.stoppedHelperIds).toContain('helper-2');
    db.update(session).set({ status: 'interrupted' }).where(eq(session.id, 'worker-1')).run();

    const late = recordHelperReport(db, {
      teamId,
      helperSessionId: 'helper-2',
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
});
