import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chiefThread, coordinatorInput, project, session, todo } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { setCoordinatorWake } from '../src/runtime/coordinator/coordinator-context.js';
import {
  clearSmartPresenceAndHolding,
  getThreadHoldingUpdates,
  recordUserMessagePresence,
} from '../src/runtime/coordinator/holding-updates.js';
import { addChiefWatch, ensureChief } from '../src/runtime/coordinator/service.js';
import { enqueueCoalescedWorkerWake } from '../src/runtime/oar/oar-worker-wake-coalesce.js';
import { bootServer, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'sibling-smart-batch-owner-token';
const disposables: Array<() => void> = [];

afterEach(() => {
  setCoordinatorWake(() => {});
  while (disposables.length > 0) {
    disposables.pop()?.();
  }
});

function setupHarness() {
  const server = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => {
    clearSmartPresenceAndHolding(server.db);
    server.dispose();
  });
  const threadId = `thread-sib-${newRecordId()}`;
  const projectId = `proj-sib-${newRecordId()}`;
  const now = Date.now();
  server.db
    .insert(project)
    .values({
      id: projectId,
      teamId: server.team.id,
      name: 'SmartBatchProj',
      repoKind: 'local',
      localPath: '/tmp/smart-batch',
      createdAt: now,
    } as typeof project.$inferInsert)
    .run();
  const chiefRow = ensureChief(server.svc, server.team.id);
  server.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      teamId: server.team.id,
      userId: server.user.id,
      projectId,
      title: 'Main',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const wakeSpy = vi.fn();
  setCoordinatorWake(wakeSpy);
  return { server, threadId, projectId, wakeSpy };
}

function seedTodoAndWatch(
  server: TestServer,
  opts: {
    id: string;
    projectId: string;
    threadId: string;
    title: string;
    phase: 'building' | 'done' | 'failed' | 'needs_input';
    seqNum: number;
    sessionId?: string;
    sessionStatus?: 'active' | 'completed' | 'failed' | 'waiting_approval';
    coordinatorTurnStepId?: string;
    ownerMessageRef?: string;
    siblings?: string[];
  },
) {
  const now = Date.now();
  const sessionId = opts.sessionId ?? `sess-${opts.id}`;
  server.db
    .insert(todo)
    .values({
      id: opts.id,
      teamId: server.team.id,
      projectId: opts.projectId,
      title: opts.title,
      phase: opts.phase,
      phaseAt: now,
      seqNum: opts.seqNum,
      latestBuildId: sessionId,
      ...(opts.coordinatorTurnStepId !== undefined
        ? { coordinatorTurn: { stepId: opts.coordinatorTurnStepId, workKey: opts.id } }
        : {}),
      ...(opts.ownerMessageRef !== undefined || opts.siblings !== undefined
        ? {
            request: {
              segments: [
                {
                  source: {
                    kind: 'chat' as const,
                    threadId: opts.threadId,
                    messageId: opts.ownerMessageRef ?? `msg-${opts.id}`,
                    span: 'whole' as const,
                  },
                  author: 'owner' as const,
                  sourceRef: opts.ownerMessageRef ?? `msg-${opts.id}`,
                  text: opts.title,
                },
              ],
              siblings: opts.siblings ?? [],
              difficulty: null,
              titleSource: 'owner' as const,
              titleSourceRef: opts.ownerMessageRef ?? null,
            },
          }
        : {}),
    })
    .run();

  if (opts.sessionStatus !== undefined) {
    server.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: server.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: opts.sessionStatus,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  addChiefWatch(server.svc, {
    teamId: server.team.id,
    todo: server.db.select().from(todo).where(eq(todo.id, opts.id)).get() as never,
    projectName: 'SmartBatchProj',
    threadId: opts.threadId,
  });
  return sessionId;
}

describe('sibling-task-aware smart batching (#8562)', () => {
  test('flushes standalone completion immediately when only an unrelated batch task is still running', () => {
    const { server, threadId, projectId, wakeSpy } = setupHarness();

    seedTodoAndWatch(server, {
      id: 'todo-batch-a-bg',
      projectId,
      threadId,
      title: 'Long background refactor',
      phase: 'building',
      seqNum: 1,
      coordinatorTurnStepId: 'step-batch-a',
      ownerMessageRef: 'msg-owner-a',
    });
    const soloSessionId = seedTodoAndWatch(server, {
      id: 'todo-batch-b-solo',
      projectId,
      threadId,
      title: 'Quick standalone lint fix',
      phase: 'done',
      seqNum: 2,
      coordinatorTurnStepId: 'step-batch-b',
      ownerMessageRef: 'msg-owner-b',
    });

    const result = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-batch-b-solo',
      sessionId: soloSessionId,
      status: 'completed',
      body: 'Lint fix completed.',
      scopeProjectId: projectId,
    });

    expect(result.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
  });

  test('holds same-batch sibling completions and flushes once as a single consolidated wake when last sibling finishes', () => {
    const { server, threadId, projectId, wakeSpy } = setupHarness();
    const s1 = seedTodoAndWatch(server, {
      id: 'todo-sib-batch-1',
      projectId,
      threadId,
      title: 'Build API handler',
      phase: 'done',
      seqNum: 1,
      coordinatorTurnStepId: 'step-batch-same',
      ownerMessageRef: 'msg-owner-same',
    });
    const s2 = seedTodoAndWatch(server, {
      id: 'todo-sib-batch-2',
      projectId,
      threadId,
      title: 'Build CLI command',
      phase: 'building',
      seqNum: 2,
      coordinatorTurnStepId: 'step-batch-same',
      ownerMessageRef: 'msg-owner-same',
    });
    const s3 = seedTodoAndWatch(server, {
      id: 'todo-sib-batch-3',
      projectId,
      threadId,
      title: 'Add integration tests',
      phase: 'building',
      seqNum: 3,
      coordinatorTurnStepId: 'step-batch-same',
      ownerMessageRef: 'msg-owner-same',
    });

    const w1 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-sib-batch-1',
      sessionId: s1,
      status: 'completed',
      body: 'API handler ready.',
      scopeProjectId: projectId,
    });
    expect(w1.deferredMs).toBe(30_000);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    server.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, 'todo-sib-batch-2')).run();
    const w2 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-sib-batch-2',
      sessionId: s2,
      status: 'completed',
      body: 'CLI command ready.',
      scopeProjectId: projectId,
    });
    expect(w2.folded).toBe(true);
    expect(w2.stepId).toBe(w1.stepId);
    expect(w2.deferredMs).toBe(30_000);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    server.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, 'todo-sib-batch-3')).run();
    const w3 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-sib-batch-3',
      sessionId: s3,
      status: 'completed',
      body: 'Integration tests passed.',
      scopeProjectId: projectId,
    });
    expect(w3.folded).toBe(true);
    expect(w3.stepId).toBe(w1.stepId);
    expect(w3.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    const pendingRows = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]?.content).toContain('todo-sib-batch-1');
    expect(pendingRows[0]?.content).toContain('todo-sib-batch-2');
    expect(pendingRows[0]?.content).toContain('todo-sib-batch-3');
  });

  test('flushes immediately on urgent failed wake even when same-batch siblings are still running', () => {
    const { server, threadId, projectId, wakeSpy } = setupHarness();
    const s1 = seedTodoAndWatch(server, {
      id: 'todo-urg-fail-1',
      projectId,
      threadId,
      title: 'Migrate schema',
      phase: 'done',
      seqNum: 1,
      coordinatorTurnStepId: 'step-urg-fail',
      ownerMessageRef: 'msg-urg-fail',
    });
    const s2 = seedTodoAndWatch(server, {
      id: 'todo-urg-fail-2',
      projectId,
      threadId,
      title: 'Run smoke deploy',
      phase: 'failed',
      seqNum: 2,
      coordinatorTurnStepId: 'step-urg-fail',
      ownerMessageRef: 'msg-urg-fail',
    });
    seedTodoAndWatch(server, {
      id: 'todo-urg-fail-3',
      projectId,
      threadId,
      title: 'Generate docs',
      phase: 'building',
      seqNum: 3,
      coordinatorTurnStepId: 'step-urg-fail',
      ownerMessageRef: 'msg-urg-fail',
    });

    const w1 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-urg-fail-1',
      sessionId: s1,
      status: 'completed',
      body: 'Schema migrated.',
      scopeProjectId: projectId,
    });
    expect(w1.deferredMs).toBe(30_000);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    const w2 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-urg-fail-2',
      sessionId: s2,
      status: 'failed',
      body: 'Smoke deploy exited with status 1.',
      scopeProjectId: projectId,
    });
    expect(w2.folded).toBe(true);
    expect(w2.stepId).toBe(w1.stepId);
    expect(w2.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
  });

  test('flushes immediately on urgent needs_input wake even with active siblings and active-chat quiet window', () => {
    const { server, threadId, projectId, wakeSpy } = setupHarness();
    const now = Date.now();
    recordUserMessagePresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      threadId,
      now,
    });

    const s1 = seedTodoAndWatch(server, {
      id: 'todo-urg-need-1',
      projectId,
      threadId,
      title: 'Clarify API contract',
      phase: 'needs_input',
      seqNum: 1,
      coordinatorTurnStepId: 'step-urg-need',
      ownerMessageRef: 'msg-urg-need',
    });
    seedTodoAndWatch(server, {
      id: 'todo-urg-need-2',
      projectId,
      threadId,
      title: 'Update fixtures',
      phase: 'building',
      seqNum: 2,
      coordinatorTurnStepId: 'step-urg-need',
      ownerMessageRef: 'msg-urg-need',
    });

    const res = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-urg-need-1',
      sessionId: s1,
      status: 'completed',
      body: 'Worker needs owner decision on pagination cursor.',
      scopeProjectId: projectId,
      createdAt: now + 5_000,
    });

    expect(res.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
  });

  test('flushes immediately on urgent waiting_approval session wake even with active siblings', () => {
    const { server, threadId, projectId, wakeSpy } = setupHarness();
    const s1 = seedTodoAndWatch(server, {
      id: 'todo-urg-appr-1',
      projectId,
      threadId,
      title: 'Approve production migration',
      phase: 'building',
      seqNum: 1,
      sessionStatus: 'waiting_approval',
      coordinatorTurnStepId: 'step-urg-appr',
      ownerMessageRef: 'msg-urg-appr',
    });
    seedTodoAndWatch(server, {
      id: 'todo-urg-appr-2',
      projectId,
      threadId,
      title: 'Backfill analytics',
      phase: 'building',
      seqNum: 2,
      sessionStatus: 'active',
      coordinatorTurnStepId: 'step-urg-appr',
      ownerMessageRef: 'msg-urg-appr',
    });

    const res = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: 'todo-urg-appr-1',
      sessionId: s1,
      status: 'completed',
      body: 'Plan ready for owner approval.',
      scopeProjectId: projectId,
    });

    expect(res.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
  });

  test('coalesces 3 concurrent same-batch completions into 1 consolidated coordinator input with zero spam', () => {
    const { server, threadId, projectId, wakeSpy } = setupHarness();
    const batch = [
      { id: 'todo-batch-n3-1', title: 'Write batch-a artifact', seqNum: 1 },
      { id: 'todo-batch-n3-2', title: 'Write batch-b artifact', seqNum: 2 },
      { id: 'todo-batch-n3-3', title: 'Write batch-c artifact', seqNum: 3 },
    ];
    const sessions = batch.map((item) =>
      seedTodoAndWatch(server, {
        id: item.id,
        projectId,
        threadId,
        title: item.title,
        phase: 'building',
        seqNum: item.seqNum,
        coordinatorTurnStepId: 'step-batch-n3',
        ownerMessageRef: 'msg-batch-n3',
      }),
    );

    const r1 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: batch[0]!.id,
      sessionId: sessions[0]!,
      status: 'completed',
      body: 'BATCH-A-OK',
      scopeProjectId: projectId,
    });
    expect(r1.deferredMs).toBeGreaterThan(0);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    const r2 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: batch[1]!.id,
      sessionId: sessions[1]!,
      status: 'completed',
      body: 'BATCH-B-OK',
      scopeProjectId: projectId,
    });
    expect(r2.deferredMs).toBeGreaterThan(0);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    for (const item of batch) {
      server.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, item.id)).run();
    }

    const r3 = enqueueCoalescedWorkerWake({ ...server.svc, wakeCoalesceMs: 30_000 }, threadId, {
      todoId: batch[2]!.id,
      sessionId: sessions[2]!,
      status: 'completed',
      body: 'BATCH-C-OK',
      scopeProjectId: projectId,
    });
    expect(r3.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();

    const pending = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.content).toContain('BATCH-A-OK');
    expect(pending[0]!.content).toContain('BATCH-B-OK');
    expect(pending[0]!.content).toContain('BATCH-C-OK');
  });
});
