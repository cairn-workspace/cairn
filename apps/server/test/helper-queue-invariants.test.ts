import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, session } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  DEFAULT_MAX_RUNNING_HELPERS,
  promoteNextQueuedHelper,
  recordHelperReport,
  registerHelperSession,
} from '../src/services/oar/hierarchical-workers.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0).reverse()) dispose();
});

function seedWorkerParent(s: ReturnType<typeof bootServer>, runEpoch = 1) {
  const now = Date.now();
  const machineId = 'mach-helper-inv-1';
  s.db
    .insert(machine)
    .values({
      id: machineId,
      teamId: s.team.id,
      name: 'runner-helper-inv',
      kind: 'remote',
      online: true,
      acceptsAutoDispatch: true,
      lastSeenAt: now,
    })
    .run();

  const parentSessionId = 'worker-parent-inv-1';
  s.db
    .insert(session)
    .values({
      id: parentSessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      runtimeSessionId: null,
      machineId,
      projectId: null,
      parentSessionId: null,
      workspaceMode: 'own',
      sharedWrite: false,
      queuedAt: null,
      dispatchClientMessageId: null,
      status: 'active',
      runEpoch,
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

  return { machineId, parentSessionId, now };
}

describe('T2 helper queue & durability regression locks (GREEN on parent and head)', () => {
  test('T2-H1-helper-key-idempotent: duplicate helperKey is idempotent, counts once against 4-slot cap, and enforces depth-1 & runEpoch', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const { machineId, parentSessionId } = seedWorkerParent(s, 3);

    expect(DEFAULT_MAX_RUNNING_HELPERS).toBe(4);

    const first = registerHelperSession(s.db, {
      teamId: s.team.id,
      machineId,
      parentSessionId,
      parentRunEpoch: 3,
      helperKey: 'review-pass',
      runtime: 'codex',
    });
    expect(first.created).toBe(true);
    expect(first.session.queuedAt).toBeNull();

    const retry = registerHelperSession(s.db, {
      teamId: s.team.id,
      machineId,
      parentSessionId,
      parentRunEpoch: 3,
      helperKey: 'review-pass',
      runtime: 'codex',
    });
    expect(retry.created).toBe(false);
    expect(retry.session.id).toBe(first.session.id);

    // 3 more distinct helpers fit inside the 4-slot limit without queueing (duplicate counted once)
    for (const key of ['h2', 'h3', 'h4']) {
      const reg = registerHelperSession(s.db, {
        teamId: s.team.id,
        machineId,
        parentSessionId,
        parentRunEpoch: 3,
        helperKey: key,
        runtime: 'codex',
      });
      expect(reg.created).toBe(true);
      expect(reg.session.queuedAt).toBeNull();
    }

    // Depth-1 enforcement: a helper cannot spawn a child helper
    expect(() =>
      registerHelperSession(s.db, {
        teamId: s.team.id,
        machineId,
        parentSessionId: first.session.id,
        parentRunEpoch: 3,
        helperKey: 'nested',
        runtime: 'codex',
      }),
    ).toThrow(HttpError);

    // Stale parent runEpoch rejected
    expect(() =>
      registerHelperSession(s.db, {
        teamId: s.team.id,
        machineId,
        parentSessionId,
        parentRunEpoch: 2,
        helperKey: 'stale-epoch-helper',
        runtime: 'codex',
      }),
    ).toThrow(HttpError);
  });

  test('T2-H2-queued-promotion-cas-and-epoch: FIFO promotes 1 slot at a time, cancels stale-epoch queued helpers, and never wakes stopped parents', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const { machineId, parentSessionId, now } = seedWorkerParent(s, 1);

    const registered = [];
    for (let i = 1; i <= 6; i += 1) {
      registered.push(
        registerHelperSession(s.db, {
          teamId: s.team.id,
          machineId,
          parentSessionId,
          parentRunEpoch: 1,
          helperKey: `job-${i}`,
          runtime: 'codex',
          maxRunningHelpers: 4,
          now: now + i * 10,
        }),
      );
    }

    expect(registered.slice(0, 4).every((r) => r.session.queuedAt === null)).toBe(true);
    expect(registered.slice(4, 6).every((r) => r.session.queuedAt !== null)).toBe(true);

    const h1Id = registered[0]!.session.id;
    const h5Id = registered[4]!.session.id;
    const h6Id = registered[5]!.session.id;

    // Complete 1 active helper -> FIFO promotes exactly job-5
    s.db
      .update(session)
      .set({ status: 'completed', closedAt: now + 100, updatedAt: now + 100 })
      .where(eq(session.id, h1Id))
      .run();

    const promoted = promoteNextQueuedHelper(s.db, {
      teamId: s.team.id,
      machineId,
      maxRunningHelpers: 4,
      now: now + 110,
    });
    expect(promoted.promotedHelperIds).toEqual([h5Id]);
    expect(promoted.cancelledHelperIds).toEqual([]);
    expect(s.db.select().from(session).where(eq(session.id, h5Id)).get()?.queuedAt).toBeNull();
    expect(s.db.select().from(session).where(eq(session.id, h6Id)).get()?.queuedAt).not.toBeNull();

    // Advance parent runEpoch -> stale queued job-6 is cancelled to interrupted and never promoted
    s.db
      .update(session)
      .set({ runEpoch: 2, updatedAt: now + 120 })
      .where(eq(session.id, parentSessionId))
      .run();

    const afterEpochAdvance = promoteNextQueuedHelper(s.db, {
      teamId: s.team.id,
      machineId,
      maxRunningHelpers: 4,
      now: now + 130,
    });
    expect(afterEpochAdvance.promotedHelperIds).toEqual([]);
    expect(afterEpochAdvance.cancelledHelperIds).toEqual([h6Id]);
    const h6Row = s.db.select().from(session).where(eq(session.id, h6Id)).get();
    expect(h6Row?.status).toBe('interrupted');
    expect(h6Row?.queuedAt).toBeNull();

    // Stop parent worker -> late helper report persists as undelivered_parent_stopped and is idempotent on (helperSessionId, turn)
    s.db
      .update(session)
      .set({ status: 'interrupted', closedAt: now + 140, updatedAt: now + 140 })
      .where(eq(session.id, parentSessionId))
      .run();

    const lateReport = recordHelperReport(s.db, {
      teamId: s.team.id,
      helperSessionId: h5Id,
      parentSessionId,
      turn: 1,
      outcome: 'completed',
      summary: 'Finished after parent stopped',
      now: now + 150,
    });
    expect(lateReport.duplicate).toBe(false);
    expect(lateReport.deliveryState).toBe('undelivered_parent_stopped');
    expect(lateReport.shouldDeliverToParent).toBe(false);

    const dupReport = recordHelperReport(s.db, {
      teamId: s.team.id,
      helperSessionId: h5Id,
      parentSessionId,
      turn: 1,
      outcome: 'completed',
      summary: 'Duplicate report',
      now: now + 160,
    });
    expect(dupReport.duplicate).toBe(true);
    expect(dupReport.reportId).toBe(lateReport.reportId);
    expect(dupReport.shouldDeliverToParent).toBe(false);
  });
});
