import { ASK_USER_QUESTION_KIND, type AskUserQuestionContent } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/accounts/providers/quota-wait.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  schedule,
  session,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  readQuestion,
  writeQuestion,
} from '../src/runtime/coordinator/coordinator-question-store.js';
import { createCoordinatorStepHelpers } from '../src/runtime/coordinator/coordinator-step-helpers.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import {
  clearSmartPresenceAndHolding,
  getThreadHoldingUpdates,
  PRESENCE_AWAY_THRESHOLD_MS,
} from '../src/runtime/coordinator/holding-updates.js';
import { classifyBatchItemsFromDb } from '../src/runtime/coordinator/holding-updates-summary.js';
import { supersedePriorFailedTodos } from '../src/runtime/coordinator/oar-coordinator-mcp-todo-link.js';
import { getChiefEnvelope } from '../src/runtime/coordinator/status.js';
import {
  appendChiefWatch,
  filterActiveWatches,
  pruneStaleChiefWatches,
  restoreChiefWatchForWorkerSession,
} from '../src/runtime/coordinator/watch-store.js';
import { OAR_QUESTION_SESSION_PREFIX } from '../src/runtime/oar/oar-card-markers.js';
import { enqueueCoalescedWorkerWake } from '../src/runtime/oar/oar-worker-wake-coalesce.js';
import { settleOarWorkerTodoStopped } from '../src/runtime/oar/worker-todo-sync-prompts.js';
import { stopActiveStepsForArchive } from '../src/runtime/tasks/build-stop.js';
import { recordClientPresence } from '../src/runtime/tasks/thread-presence.js';
import {
  createTodo,
  listTodos,
  setTodoArchived,
  setTodoPhase,
} from '../src/runtime/tasks/todos.js';
import { ARCHIVED_SCHEDULE_PAUSE_REASON } from '../src/state/schedules/schedules.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposables.splice(0)) dispose();
});

function seedChiefAndThread(srv: ReturnType<typeof bootServer>, suffix: string) {
  const now = nowMs();
  const chiefId = ensureChief({ db: srv.db, user: srv.user } as never, srv.team.id).id;
  const threadId = `thread-lifecycle-${suffix}-${now}`;
  srv.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: srv.team.id,
      chiefId,
      userId: srv.user.id,
      sessionId: `coord-lifecycle-${suffix}-${now}`,
      sessionOpenedAt: now,
      title: 'Chief',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { chiefId, threadId };
}

function seedWorkerSession(
  srv: ReturnType<typeof bootServer>,
  opts: {
    id: string;
    status?: 'active' | 'completed' | 'failed' | 'disposed';
    parentChiefThreadId?: string | null;
    machineId?: string | null;
  },
) {
  const now = nowMs();
  srv.db
    .insert(session)
    .values({
      id: opts.id,
      teamId: srv.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      status: opts.status ?? 'failed',
      machineId: opts.machineId ?? null,
      parentChiefThreadId: opts.parentChiefThreadId ?? null,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedOpenCards(srv: ReturnType<typeof bootServer>, threadId: string, sessionId: string) {
  const now = nowMs();
  const questionReqId = `q-${sessionId}`;
  const mergeReqId = `m-${sessionId}`;
  const taskCard: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: questionReqId,
    status: 'pending',
    questions: [
      {
        header: 'Confirm',
        question: 'Proceed?',
        options: [{ label: 'Yes', description: 'Continue' }],
        multiSelect: false,
      },
    ],
    answers: null,
    askedFor: [`${OAR_QUESTION_SESSION_PREFIX}${sessionId}`],
    parkedAt: now,
  };
  const mergeCard: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: mergeReqId,
    status: 'pending',
    questions: [
      {
        header: 'Merge',
        question: 'Ship changes?',
        options: [{ label: 'Merge', description: 'Land branch' }],
        multiSelect: false,
      },
    ],
    answers: null,
    merge: {
      sessionId,
      headSha: 'abc1234',
      option: 'Merge',
    },
  };
  writeQuestion(srv.db, threadId, questionReqId, taskCard, now);
  writeQuestion(srv.db, threadId, mergeReqId, mergeCard, now + 1);
  return { questionReqId, mergeReqId };
}

function seedSchedule(srv: ReturnType<typeof bootServer>, todoId: string, projectId: string) {
  const now = nowMs();
  const scheduleId = `sched-${todoId}`;
  srv.db
    .insert(schedule)
    .values({
      id: scheduleId,
      teamId: srv.team.id,
      projectId,
      todoId,
      kind: 'cron',
      cron: '0 * * * *',
      tz: 'UTC',
      createdBy: srv.user.id,
      enabled: true,
      nextRunAt: now + 60_000,
      createdAt: now,
    })
    .run();
  return scheduleId;
}

function seedQuotaWait(srv: ReturnType<typeof bootServer>, sessionId: string) {
  applyOarQuotaWait(
    { ...srv.svc, oarWorkers: () => oarWorkerDispatchOf(srv.ctx as AppContext) },
    {
      sessionId,
      teamId: srv.team.id,
      block: {
        providerId: 'antigravity',
        kind: 'quota',
        label: 'Antigravity',
        reason: 'quota exhausted',
        retryAfterMs: 60_000,
      },
    },
  );
}

describe('thread lifecycle convergence (#8107)', () => {
  test('supersedePriorFailedTodos atomically archives superseded failed/stopped tasks and tears down watches, held updates, schedules, quota waits, and open cards without touching siblings', async () => {
    const srv = bootServer();
    disposables.push(() => {
      clearSmartPresenceAndHolding(srv.db);
      srv.dispose();
    });
    const projectId = await postProject(srv.app, 'Lifecycle');
    const { chiefId, threadId } = seedChiefAndThread(srv, 'supersede');
    const machineId = insertMachine(srv, { name: 'runner-sup' });
    srv.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex('tok-sup') })
      .where(eq(machineTable.id, machineId))
      .run();

    const failedPrior = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Fix opening timeout',
      spec: 'first try',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    seedWorkerSession(srv, {
      id: 'sess-failed-prior',
      status: 'failed',
      parentChiefThreadId: threadId,
      machineId,
    });
    srv.db
      .update(todo)
      .set({ phase: 'failed', latestBuildId: 'sess-failed-prior' })
      .where(eq(todo.id, failedPrior.id))
      .run();

    const stoppedPrior = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Explicitly stopped retry source',
      spec: 'stopped try',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    srv.db.update(todo).set({ phase: 'stopped' }).where(eq(todo.id, stoppedPrior.id)).run();

    const unrelatedFailed = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Unrelated failure',
      spec: 'keep me',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, unrelatedFailed.id)).run();

    const activeSibling = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Active sibling',
      spec: 'running',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    srv.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, activeSibling.id)).run();

    const replacement = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Fix opening timeout',
      spec: 'retry try',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    srv.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, replacement.id)).run();

    for (const [id, seqNum, title, phase] of [
      [failedPrior.id, 1, failedPrior.title, 'building'],
      [stoppedPrior.id, 2, stoppedPrior.title, 'building'],
      [unrelatedFailed.id, 3, unrelatedFailed.title, 'failed'],
      [activeSibling.id, 4, activeSibling.title, 'building'],
    ] as const) {
      const fresh = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!;
      appendChiefWatch({ db: srv.db }, fresh, {
        todo: { id, projectId, seqNum, title, phase },
        projectName: 'Lifecycle',
        threadId,
      });
    }

    const schedId = seedSchedule(srv, failedPrior.id, projectId);
    seedQuotaWait(srv, 'sess-failed-prior');
    const { questionReqId, mergeReqId } = seedOpenCards(srv, threadId, 'sess-failed-prior');

    // Hold an update for failedPrior while user is focused elsewhere so holding_updates tracks it.
    recordClientPresence(srv.db, {
      userId: srv.user.id,
      teamId: srv.team.id,
      clientId: 'client-sup',
      kind: 'desktop',
      focused: false,
      activeThreadId: threadId,
      screenLocked: true,
      systemIdleSec: 3600,
      canNotify: true,
      seq: 1,
      automation: false,
    });
    enqueueCoalescedWorkerWake(srv.svc, threadId, {
      todoId: failedPrior.id,
      sessionId: 'sess-failed-prior',
      status: 'failed',
      body: 'opening_timeout',
      scopeProjectId: projectId,
      createdAt: Date.now() + PRESENCE_AWAY_THRESHOLD_MS + 1_000,
    });
    expect(getThreadHoldingUpdates(srv.db, threadId)?.todoIds).toContain(failedPrior.id);

    const superseded = supersedePriorFailedTodos(
      { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user, convHub: srv.convHub },
      {
        newTodoId: replacement.id,
        projectId,
        title: replacement.title,
        explicitSourceTodoId: stoppedPrior.id,
      },
    );

    expect(superseded).toEqual([failedPrior.id, stoppedPrior.id]);

    const failedRow = srv.db.select().from(todo).where(eq(todo.id, failedPrior.id)).get();
    const stoppedRow = srv.db.select().from(todo).where(eq(todo.id, stoppedPrior.id)).get();
    const unrelatedRow = srv.db.select().from(todo).where(eq(todo.id, unrelatedFailed.id)).get();
    const siblingRow = srv.db.select().from(todo).where(eq(todo.id, activeSibling.id)).get();

    expect(failedRow?.supersededBy).toBe(replacement.id);
    expect(failedRow?.archivedAt).not.toBeNull();
    expect(stoppedRow?.supersededBy).toBe(replacement.id);
    expect(stoppedRow?.archivedAt).not.toBeNull();
    expect(unrelatedRow?.supersededBy).toBeNull();
    expect(unrelatedRow?.archivedAt).toBeNull();
    expect(siblingRow?.archivedAt).toBeNull();

    const activeIds = listTodos(srv.svc, { teamId: srv.team.id, archived: false }).map((t) => t.id);
    expect(activeIds).not.toContain(failedPrior.id);
    expect(activeIds).not.toContain(stoppedPrior.id);
    expect(activeIds).toContain(replacement.id);
    expect(activeIds).toContain(unrelatedFailed.id);
    expect(activeIds).toContain(activeSibling.id);

    const archivedIds = listTodos(srv.svc, { teamId: srv.team.id, archived: true }).map(
      (t) => t.id,
    );
    expect(archivedIds).toContain(failedPrior.id);
    expect(archivedIds).toContain(stoppedPrior.id);

    const watchesAfter =
      srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()?.watches ?? [];
    expect(watchesAfter.map((w) => w.todoId)).toEqual([unrelatedFailed.id, activeSibling.id]);

    const schedRow = srv.db.select().from(schedule).where(eq(schedule.id, schedId)).get();
    expect(schedRow?.enabled).toBe(false);
    expect(schedRow?.pausedReason).toBe(ARCHIVED_SCHEDULE_PAUSE_REASON);

    expect(quotaWaitForSession({ db: srv.db }, 'sess-failed-prior')).toBeNull();

    expect(readQuestion(srv.db, threadId, questionReqId)?.status).toBe('cancelled');
    expect(readQuestion(srv.db, threadId, questionReqId)?.cancelKind).toBe('task_ended');
    expect(readQuestion(srv.db, threadId, mergeReqId)?.status).toBe('cancelled');
    expect(readQuestion(srv.db, threadId, mergeReqId)?.cancelKind).toBe('task_ended');

    expect(getThreadHoldingUpdates(srv.db, threadId)).toBeNull();
  });

  test('startup recovery heals legacy unarchived superseded failed/stopped tasks and prunes stopped/superseded watches across read/restore/summary paths', async () => {
    const srv = bootServer();
    disposables.push(() => srv.dispose());
    const projectId = await postProject(srv.app, 'LegacyHeal');
    const { chiefId, threadId } = seedChiefAndThread(srv, 'startup');

    const replacement = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Replacement',
      spec: 'new',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    const legacySuperseded = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Legacy superseded failure',
      spec: 'old',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    seedWorkerSession(srv, {
      id: 'sess-legacy-sup',
      status: 'failed',
      parentChiefThreadId: threadId,
    });
    srv.db
      .update(todo)
      .set({
        phase: 'failed',
        supersededBy: replacement.id,
        archivedAt: null,
        latestBuildId: 'sess-legacy-sup',
      })
      .where(eq(todo.id, legacySuperseded.id))
      .run();
    const legacySchedId = seedSchedule(srv, legacySuperseded.id, projectId);
    seedQuotaWait(srv, 'sess-legacy-sup');

    const legacyStopped = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Legacy stopped task',
      spec: 'stopped',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    seedWorkerSession(srv, {
      id: 'sess-legacy-stopped',
      status: 'disposed',
      parentChiefThreadId: threadId,
    });
    srv.db
      .update(todo)
      .set({ phase: 'stopped', archivedAt: null, latestBuildId: 'sess-legacy-stopped' })
      .where(eq(todo.id, legacyStopped.id))
      .run();

    const activeTask = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Healthy active task',
      spec: 'active',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    srv.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, activeTask.id)).run();

    for (const [id, seqNum, title] of [
      [legacySuperseded.id, 1, legacySuperseded.title],
      [legacyStopped.id, 2, legacyStopped.title],
      [activeTask.id, 3, activeTask.title],
    ] as const) {
      const fresh = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!;
      appendChiefWatch({ db: srv.db }, fresh, {
        todo: { id, projectId, seqNum, title, phase: 'building' },
        projectName: 'LegacyHeal',
        threadId,
      });
    }

    // Even before startup pruning runs, read and summary paths must hide stopped/superseded watches.
    const rawWatches = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!.watches;
    expect(filterActiveWatches(srv.db, rawWatches).map((w) => w.todoId)).toEqual([activeTask.id]);
    const envBefore = getChiefEnvelope(srv.svc as never, srv.team.id);
    expect(envBefore.watches.map((w) => w.todoId)).toEqual([activeTask.id]);

    const batchBefore = classifyBatchItemsFromDb(srv.db, threadId, [
      { todoId: legacySuperseded.id, title: legacySuperseded.title, status: 'failed' },
    ]);
    expect(batchBefore.map((item) => item.todoId)).not.toContain(legacySuperseded.id);
    expect(batchBefore.map((item) => item.todoId)).not.toContain(legacyStopped.id);
    expect(batchBefore.map((item) => item.todoId)).toContain(activeTask.id);

    // Startup recovery archives legacy superseded rows and prunes stopped/superseded watches.
    const helpers = createCoordinatorStepHelpers({
      db: srv.db,
      machine: { db: srv.db, box: srv.secretBox } as never,
      storageDir: srv.dataDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      runningSteps: new Map(),
      supervisor: { hasActiveTurn: () => false } as never,
      now: nowMs,
      hasActiveDrain: () => false,
      wake: () => {},
    });
    helpers.recoverOrphanedThreadsOnStartup();

    const healedSuperseded = srv.db
      .select()
      .from(todo)
      .where(eq(todo.id, legacySuperseded.id))
      .get();
    expect(healedSuperseded?.archivedAt).not.toBeNull();
    expect(
      srv.db.select().from(schedule).where(eq(schedule.id, legacySchedId)).get()?.enabled,
    ).toBe(false);
    expect(quotaWaitForSession({ db: srv.db }, 'sess-legacy-sup')).toBeNull();

    // Non-superseded stopped task stays unarchived, but its stale watch is pruned.
    const healedStopped = srv.db.select().from(todo).where(eq(todo.id, legacyStopped.id)).get();
    expect(healedStopped?.archivedAt).toBeNull();
    const watchesAfter =
      srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()?.watches ?? [];
    expect(watchesAfter.map((w) => w.todoId)).toEqual([activeTask.id]);

    // restoreChiefWatchForWorkerSession must refuse to resurrect watches for stopped or superseded tasks.
    restoreChiefWatchForWorkerSession(
      { db: srv.db },
      { teamId: srv.team.id, sessionId: 'sess-legacy-stopped', threadId },
    );
    restoreChiefWatchForWorkerSession(
      { db: srv.db },
      { teamId: srv.team.id, sessionId: 'sess-legacy-sup', threadId },
    );
    expect(pruneStaleChiefWatches(srv.db, srv.team.id)).toBe(0);
    expect(
      srv.db
        .select()
        .from(chief)
        .where(eq(chief.id, chiefId))
        .get()
        ?.watches.map((w) => w.todoId),
    ).toEqual([activeTask.id]);
  });

  test('stopping a watched task clears chief.watches across setTodoPhase, settleOarWorkerTodoStopped, and stopActiveStepsForArchive while preserving user-stop Coordinator notification', async () => {
    const srv = bootServer();
    disposables.push(() => srv.dispose());
    const projectId = await postProject(srv.app, 'StopWatch');
    const { chiefId, threadId } = seedChiefAndThread(srv, 'stop');

    const tPhaseStop = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Stop via setTodoPhase',
      spec: '',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    const tSettleStop = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Stop via settleOarWorkerTodoStopped',
      spec: '',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    const tPersonStop = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Stop via person with watch-only session',
      spec: '',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    const tSibling = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Keep watching sibling',
      spec: '',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });

    seedWorkerSession(srv, {
      id: 'sess-settle-stop',
      status: 'active',
      parentChiefThreadId: threadId,
    });
    seedWorkerSession(srv, {
      id: 'sess-person-stop',
      status: 'active',
      parentChiefThreadId: null,
    });
    srv.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, tPhaseStop.id)).run();
    srv.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: 'sess-settle-stop' })
      .where(eq(todo.id, tSettleStop.id))
      .run();
    srv.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: 'sess-person-stop' })
      .where(eq(todo.id, tPersonStop.id))
      .run();
    srv.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, tSibling.id)).run();

    for (const [id, seqNum, title] of [
      [tPhaseStop.id, 1, tPhaseStop.title],
      [tSettleStop.id, 2, tSettleStop.title],
      [tPersonStop.id, 3, tPersonStop.title],
      [tSibling.id, 4, tSibling.title],
    ] as const) {
      const fresh = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!;
      appendChiefWatch({ db: srv.db }, fresh, {
        todo: { id, projectId, seqNum, title, phase: 'building' },
        projectName: 'StopWatch',
        threadId,
      });
    }

    setTodoPhase(srv.svc, tPhaseStop.id, 'stopped', {}, { cause: 'stop' });
    settleOarWorkerTodoStopped(srv.svc as never, {
      id: 'sess-settle-stop',
      teamId: srv.team.id,
      kind: 'worker',
    });
    stopActiveStepsForArchive(
      { ...srv.svc, machineHub: srv.machineHub, oarWorkers: () => oarWorkerDispatchOf(srv.ctx) },
      tPersonStop.id,
      { actor: 'person', reason: 'user clicked stop' },
    );

    const remainingWatches =
      srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()?.watches ?? [];
    expect(remainingWatches.map((w) => w.todoId)).toEqual([tSibling.id]);

    // The watch-only person-stopped task must still have enqueued its stopped wake on threadId.
    const wakes = srv.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes.some((row) => row.content.includes(tPersonStop.id))).toBe(true);
  });

  test('setTodoArchived closes dangling open task/merge cards atomically and getChiefEnvelope refreshes watches in O(1) SQL queries', async () => {
    const srv = bootServer();
    disposables.push(() => srv.dispose());
    const projectId = await postProject(srv.app, 'ArchiveBatch');
    const { chiefId, threadId } = seedChiefAndThread(srv, 'archive-batch');

    const tArchive = createTodo(srv.svc, {
      teamId: srv.team.id,
      projectId,
      title: 'Archive with open cards',
      spec: '',
      createdBy: srv.user.id,
      ownerId: srv.user.id,
    });
    seedWorkerSession(srv, {
      id: 'sess-arch-cards',
      status: 'completed',
      parentChiefThreadId: threadId,
    });
    srv.db
      .update(todo)
      .set({ phase: 'waiting_merge', latestBuildId: 'sess-arch-cards', hasChanges: true })
      .where(eq(todo.id, tArchive.id))
      .run();
    const { questionReqId, mergeReqId } = seedOpenCards(srv, threadId, 'sess-arch-cards');
    appendChiefWatch(
      { db: srv.db },
      srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!,
      {
        todo: {
          id: tArchive.id,
          projectId,
          seqNum: 1,
          title: tArchive.title,
          phase: 'waiting_merge',
        },
        projectName: 'ArchiveBatch',
        threadId,
      },
    );

    setTodoArchived(srv.svc, tArchive.id, true);

    expect(
      srv.db
        .select()
        .from(chief)
        .where(eq(chief.id, chiefId))
        .get()
        ?.watches.map((w) => w.todoId),
    ).toEqual([]);
    expect(readQuestion(srv.db, threadId, questionReqId)?.status).toBe('cancelled');
    expect(readQuestion(srv.db, threadId, questionReqId)?.cancelKind).toBe('task_ended');
    expect(readQuestion(srv.db, threadId, mergeReqId)?.status).toBe('cancelled');
    expect(readQuestion(srv.db, threadId, mergeReqId)?.cancelKind).toBe('task_ended');
    // Confirm the DB message rows were actually updated.
    expect(
      srv.db.select().from(chiefMessage).where(eq(chiefMessage.id, mergeReqId)).get(),
    ).toBeDefined();

    // Seed 4 active watches whose stored phase ('building') lags behind DB phase ('waiting_merge').
    const watchedIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const created = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: `Watched task ${i}`,
        spec: '',
        createdBy: srv.user.id,
        ownerId: srv.user.id,
      });
      srv.db.update(todo).set({ phase: 'waiting_merge' }).where(eq(todo.id, created.id)).run();
      appendChiefWatch(
        { db: srv.db },
        srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!,
        {
          todo: {
            id: created.id,
            projectId,
            seqNum: i + 2,
            title: created.title,
            phase: 'building',
          },
          projectName: 'ArchiveBatch',
          threadId,
        },
      );
      watchedIds.push(created.id);
    }

    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    const env = getChiefEnvelope(srv.svc as never, srv.team.id);
    const todoSqlCalls = prepareSpy.mock.calls
      .map(([sqlText]) => String(sqlText))
      .filter((q) => /\bfrom\s+"?todo"?\b/i.test(q));
    prepareSpy.mockRestore();

    expect(env.watches.map((w) => w.todoId)).toEqual(watchedIds);
    expect(env.watches.every((w) => w.phase === 'waiting_merge')).toBe(true);
    // Must refresh all 4 watches in a single batched query (not 1 + N = 5 queries).
    expect(todoSqlCalls.length).toBeLessThanOrEqual(1);
  });
});
