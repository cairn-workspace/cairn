import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread, coordinatorInput, project, session, todo } from '../src/db/schema.js';
import { executeAction } from '../src/services/actions/action-registry.js';
import { compactionStateBlock } from '../src/services/conversations/compaction-state.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-context.js';
import {
  clearSmartPresenceAndHolding,
  getThreadHoldingUpdates,
  registerHeldWorkerWake,
} from '../src/services/coordinator/holding-updates.js';
import { classifyBatchItemsFromDb } from '../src/services/coordinator/holding-updates-summary.js';
import {
  addChiefWatch,
  ensureChief,
  getChiefEnvelope,
  handoffChiefThread,
  rewatchCreatingThread,
} from '../src/services/coordinator/service.js';
import {
  pruneStaleChiefWatches,
  restoreChiefWatchForWorkerSession,
} from '../src/services/coordinator/watch-store.js';
import {
  clearWorkerWakeCoalesceTimers,
  enqueueCoalescedWorkerWake,
} from '../src/services/oar/oar-worker-wake-coalesce.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { setTodoArchived, setTodoPhase } from '../src/services/tasks/todos.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  clearWorkerWakeCoalesceTimers();
  setCoordinatorWake(() => {});
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup() {
  const s = bootServer();
  cleanups.push(() => {
    clearSmartPresenceAndHolding(s.db);
    s.dispose();
  });
  seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-4-6' });
  const chiefRow = ensureChief(s.svc, s.team.id);
  const now = Date.now();
  s.db
    .insert(project)
    .values([
      {
        id: 'proj-active',
        teamId: s.team.id,
        name: 'Active Repo',
        repoKind: 'local',
        localPath: '/tmp/active',
        createdAt: now,
      },
      {
        id: 'proj-to-archive',
        teamId: s.team.id,
        name: 'Archived Repo',
        repoKind: 'local',
        localPath: '/tmp/archived',
        createdAt: now,
      },
    ] as (typeof project.$inferInsert)[])
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread-watch-main',
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Main thread',
      sessionId: 'sess-main',
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { s, chiefRow, now };
}

function insertWatchedTodo(
  s: TestServer,
  opts: {
    id: string;
    projectId: string;
    title: string;
    phase: 'todo' | 'building' | 'needs_input' | 'waiting_merge' | 'done' | 'closed';
    seqNum: number;
    archivedAt?: number | null;
    latestBuildId?: string | null;
    sourceKind?: 'manual' | 'orchestration';
    sourceRef?: string | null;
  },
) {
  const now = Date.now();
  s.db
    .insert(todo)
    .values({
      id: opts.id,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: opts.title,
      phase: opts.phase,
      phaseAt: now,
      seqNum: opts.seqNum,
      archivedAt: opts.archivedAt ?? null,
      latestBuildId: opts.latestBuildId ?? null,
      ...(opts.sourceKind !== undefined ? { sourceKind: opts.sourceKind } : {}),
      ...(opts.sourceRef !== undefined ? { sourceRef: opts.sourceRef } : {}),
    })
    .run();
  const row = s.db.select().from(todo).where(eq(todo.id, opts.id)).get()!;
  addChiefWatch(s.svc, {
    teamId: s.team.id,
    todo: row as never,
    projectName: opts.projectId === 'proj-active' ? 'Active Repo' : 'Archived Repo',
    threadId: 'thread-watch-main',
  });
  return row;
}

describe('chief.watches active-only invariant', () => {
  test('archiving, closing a task, or archiving its project removes it from chief.watches', () => {
    const { s, chiefRow } = setup();
    insertWatchedTodo(s, {
      id: 'todo-keep',
      projectId: 'proj-active',
      title: 'Still active',
      phase: 'building',
      seqNum: 1,
    });
    insertWatchedTodo(s, {
      id: 'todo-archive',
      projectId: 'proj-active',
      title: '跑',
      phase: 'needs_input',
      seqNum: 2,
    });
    insertWatchedTodo(s, {
      id: 'todo-close',
      projectId: 'proj-active',
      title: 'Close me',
      phase: 'todo',
      seqNum: 3,
    });
    insertWatchedTodo(s, {
      id: 'todo-proj-archived',
      projectId: 'proj-to-archive',
      title: 'In archived project',
      phase: 'building',
      seqNum: 4,
    });

    setTodoArchived(s.svc, 'todo-archive', true);
    setTodoPhase(s.svc, 'todo-close', 'closed');
    executeAction(
      { db: s.db, reposDir: s.reposDir, hub: s.hub },
      {
        id: 'project.archive',
        input: { projectId: 'proj-to-archive' },
        actor: 'user',
        surface: 'web',
        teamId: s.team.id,
      },
    );

    const remaining = s.db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.id, chiefRow.id))
      .get()
      ?.watches.map((w) => w.todoId);
    expect(remaining).toEqual(['todo-keep']);
  });

  test('all watch readers, wake coalescer, compaction, and handoff exclude stale archived/closed/deleted watches', () => {
    const { s, chiefRow, now } = setup();
    // Active task
    insertWatchedTodo(s, {
      id: 'todo-live',
      projectId: 'proj-active',
      title: 'Live task',
      phase: 'done',
      seqNum: 1,
    });
    // Stale watches inserted directly to simulate pre-existing DB dirt (including archived "跑").
    insertWatchedTodo(s, {
      id: 'todo-quota-archived',
      projectId: 'proj-active',
      title: '跑',
      phase: 'building',
      archivedAt: now - 10_000,
      seqNum: 2,
    });
    insertWatchedTodo(s, {
      id: 'todo-old-needs-input',
      projectId: 'proj-active',
      title: 'Old needs input',
      phase: 'needs_input',
      archivedAt: now - 20_000,
      seqNum: 3,
    });
    insertWatchedTodo(s, {
      id: 'todo-old-closed',
      projectId: 'proj-active',
      title: 'Old closed',
      phase: 'closed',
      seqNum: 4,
    });
    // Archived project watch
    s.db
      .update(project)
      .set({ archivedAt: now - 5_000 })
      .where(eq(project.id, 'proj-to-archive'))
      .run();
    insertWatchedTodo(s, {
      id: 'todo-in-archived-proj',
      projectId: 'proj-to-archive',
      title: 'Old archived project task',
      phase: 'waiting_merge',
      seqNum: 5,
    });
    // Deleted task watch (present only in chief.watches JSON)
    const currentWatches = s.db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.id, chiefRow.id))
      .get()!.watches;
    s.db
      .update(chief)
      .set({
        watches: [
          ...currentWatches,
          {
            todoId: 'todo-deleted',
            projectId: 'proj-active',
            seqNum: 6,
            title: 'Ghost deleted task',
            projectName: 'Active Repo',
            phase: 'waiting_merge',
            reason: 'dispatch',
            createdAt: now - 30_000,
            threadId: 'thread-watch-main',
            threadTitle: 'Main thread',
          },
        ],
      })
      .where(eq(chief.id, chiefRow.id))
      .run();

    // 1) classifyBatchItemsFromDb drops every stale watched task and any archived entry
    const classified = classifyBatchItemsFromDb(s.db, 'thread-watch-main', [
      { todoId: 'todo-quota-archived', status: 'completed', title: '跑' },
    ]);
    expect(classified).toEqual([]);

    // 2) getThreadHoldingUpdates returns null when only archived entries are held
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'step-held-stale',
        threadId: 'thread-watch-main',
        stepId: 'step-held-stale',
        kind: 'initial',
        ownerMessageIds: [],
        content: 'wake',
        state: 'pending',
        createdAt: now,
      })
      .run();
    registerHeldWorkerWake(s.db, {
      threadId: 'thread-watch-main',
      teamId: s.team.id,
      userId: s.user.id,
      stepId: 'step-held-stale',
      reason: 'away',
      item: { todoId: 'todo-quota-archived', status: 'completed', title: '跑' },
      delayMs: null,
      now,
    });
    expect(getThreadHoldingUpdates(s.db, 'thread-watch-main', now)).toBeNull();

    // 3) hasOtherActiveWatchedSibling (via enqueueCoalescedWorkerWake) ignores archived building sibling ("跑")
    const wake = enqueueCoalescedWorkerWake(s.svc, 'thread-watch-main', {
      todoId: 'todo-live',
      sessionId: 'sess-live',
      status: 'completed',
      body: 'Live task finished.',
      createdAt: now,
    });
    expect(wake.deferredMs).toBe(0);

    // 4) getChiefEnvelope refreshes watches and omits all stale tasks
    const envelope = getChiefEnvelope(s.svc, s.team.id, 'thread-watch-main');
    expect(envelope.watches.map((w) => w.todoId)).toEqual(['todo-live']);

    // 5) compactionStateBlock omits all stale watches
    const stateText = compactionStateBlock(s.db, {
      teamId: s.team.id,
      threadId: 'thread-watch-main',
    });
    expect(stateText).toContain('todo-live');
    expect(stateText).not.toContain('todo-quota-archived');
    expect(stateText).not.toContain('todo-old-needs-input');
    expect(stateText).not.toContain('todo-old-closed');
    expect(stateText).not.toContain('todo-in-archived-proj');
    expect(stateText).not.toContain('todo-deleted');

    // 6) handoffChiefThread drops stale watches instead of migrating them
    const handed = handoffChiefThread(s.svc, s.team.id, {
      threadId: 'thread-watch-main',
      focus: 'Continue cleanly',
    });
    const migratedWatches = s.db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.id, chiefRow.id))
      .get()!.watches;
    expect(migratedWatches.map((w) => [w.todoId, w.threadId])).toEqual([
      ['todo-live', handed.thread.id],
    ]);
  });

  test('pruneStaleChiefWatches purges pre-existing dirty rows and watch restoration skips archived tasks', () => {
    const { s, chiefRow, now } = setup();
    s.db
      .insert(session)
      .values({
        id: 'sess-archived-worker',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'active',
        epochCursors: {},
        parentChiefThreadId: 'thread-watch-main',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-archived-orch',
        teamId: s.team.id,
        projectId: 'proj-active',
        title: '跑',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        archivedAt: now - 1000,
        latestBuildId: 'sess-archived-worker',
        sourceKind: 'orchestration',
        sourceRef: 'thread:thread-watch-main',
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-active-keep',
        teamId: s.team.id,
        projectId: 'proj-active',
        title: 'Keep me',
        phase: 'building',
        phaseAt: now,
        seqNum: 2,
      })
      .run();
    addChiefWatch(s.svc, {
      teamId: s.team.id,
      todo: s.db.select().from(todo).where(eq(todo.id, 'todo-active-keep')).get() as never,
      projectName: 'Active Repo',
      threadId: 'thread-watch-main',
    });

    // Neither restoreChiefWatchForWorkerSession nor rewatchCreatingThread re-adds an archived todo
    restoreChiefWatchForWorkerSession(s.svc, {
      teamId: s.team.id,
      sessionId: 'sess-archived-worker',
      threadId: 'thread-watch-main',
    });
    const archivedRecord = getTodo(s.svc, 'todo-archived-orch');
    if (archivedRecord !== null) rewatchCreatingThread(s.svc, archivedRecord);
    expect(
      s.db
        .select({ watches: chief.watches })
        .from(chief)
        .where(eq(chief.id, chiefRow.id))
        .get()!
        .watches.map((w) => w.todoId),
    ).toEqual(['todo-active-keep']);

    // Inject stale entry and verify pruneStaleChiefWatches removes only the stale entry
    const cur = s.db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.id, chiefRow.id))
      .get()!.watches;
    s.db
      .update(chief)
      .set({
        watches: [
          ...cur,
          {
            todoId: 'todo-archived-orch',
            projectId: 'proj-active',
            seqNum: 1,
            title: '跑',
            projectName: 'Active Repo',
            phase: 'building',
            reason: 'dispatch',
            createdAt: now - 1000,
            threadId: 'thread-watch-main',
            threadTitle: 'Main thread',
          },
        ],
      })
      .where(and(eq(chief.id, chiefRow.id)))
      .run();
    expect(pruneStaleChiefWatches(s.db)).toBe(1);
    expect(
      s.db
        .select({ watches: chief.watches })
        .from(chief)
        .where(eq(chief.id, chiefRow.id))
        .get()!
        .watches.map((w) => w.todoId),
    ).toEqual(['todo-active-keep']);
  });
});
