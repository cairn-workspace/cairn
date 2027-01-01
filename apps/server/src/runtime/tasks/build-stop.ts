import type { OarSessionStatus } from '@cairn/shared';
import {
  ENDED_OAR_SESSION_STATUSES,
  isEndedOarSessionStatus,
  SSE_EVENT_TYPES,
  type StopAttribution,
  TURN_RUNNING_OAR_SESSION_STATUSES,
} from '@cairn/shared';
import { and, eq, inArray, notInArray, or } from 'drizzle-orm';
import { cancelQuotaWaitControl } from '../../accounts/providers/quota-classifier.js';
import type { Db } from '../../db/client.js';
import { session, todo, todoRun } from '../../db/schema.js';
import { NotFoundError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  cascadeStopHelpersForParent,
  notifyHelperSlotChange,
  promoteNextQueuedHelper,
} from '../../runtime/oar/hierarchical-workers.js';
import { closeOarWorkerCardsForSession } from '../../runtime/oar/oar-control-plane-hooks.js';
import { expireStoppingSession, STOP_ACK_TIMEOUT_MS } from '../../runtime/oar/oar-stop-timeout.js';
import { cancelPendingOarSessionFollowups } from '../../runtime/oar/oar-worker-dispatch.js';
import { notifyCoordinatorOfStoppedWorker } from '../../runtime/oar/oar-worker-todo-sync.js';
import { writeSessionStatus } from '../../runtime/oar/session-writers.js';
import { supersededSessionCondition } from '../../runtime/oar/superseded-session.js';
import { firstActiveWatchThreadIdForTodo } from '../coordinator/watch-store.js';
import type { BuildDeps } from './build-core.js';
import { settleAfterStopPhase } from './build-stop-phase.js';
import {
  type OarSessionControlDeps,
  sendOarWorkerControl,
  workerSessionForTodo,
} from './queued-send.js';
import { stopProjectTaskAppsIfLive, stopTaskAppIfLive } from './task-apps.js';
import { endMergeOfStoppedSession } from './task-ship.js';
import {
  cancelPendingOarFollowupsForTodo,
  closeSessionCardsForCleanup,
} from './todo-archive-cleanup.js';
import { writeTodoPhase } from './todo-writers.js';
import { setTodoPhase } from './todos.js';

export { settleAfterStopPhase };

type TodoRow = typeof todo.$inferSelect;

type WorkerSessionStopRow = Pick<
  typeof session.$inferSelect,
  'id' | 'machineId' | 'status' | 'runEpoch'
>;

type StopWorkerDeps = Pick<BuildDeps, 'db' | 'convHub' | 'oarWorkers'> & OarSessionControlDeps;

function cascadeStopParentHelpers(
  db: Db,
  sessionRow: Pick<WorkerSessionStopRow, 'id' | 'machineId'> & { teamId?: string },
  now: number,
): number {
  const stopped = cascadeStopHelpersForParent(db, sessionRow.id, now).stoppedHelperIds.length;
  if (stopped > 0 && sessionRow.machineId !== null) {
    const teamId =
      sessionRow.teamId ??
      db.select({ teamId: session.teamId }).from(session).where(eq(session.id, sessionRow.id)).get()
        ?.teamId;
    if (teamId !== undefined) {
      promoteNextQueuedHelper(db, { teamId, machineId: sessionRow.machineId, now });
      notifyHelperSlotChange(db, sessionRow.machineId);
    }
  }
  return stopped;
}

function endMergeOfStopped(deps: StopWorkerDeps, sessionId: string): void {
  const dispatch = deps.oarWorkers?.();
  if (dispatch !== undefined) endMergeOfStoppedSession(dispatch, sessionId);
}

export function stopOarWorker(
  deps: StopWorkerDeps,
  sessionRow: WorkerSessionStopRow,
  reason: string,
  options: { timeoutMs?: number } = {},
): { delivered: boolean; status: OarSessionStatus } {
  if (isEndedOarSessionStatus(sessionRow.status) || sessionRow.status === 'stopping') {
    return { delivered: false, status: sessionRow.status as OarSessionStatus };
  }
  if (sessionRow.status === 'warm_idle') return disposeOarWorker(deps, sessionRow, reason);

  const now = nowMs();
  const delivered = sendOarWorkerControl(deps, sessionRow, 'abort', {
    reason,
    offlineTolerant: true,
  });
  const status: OarSessionStatus = delivered ? 'stopping' : 'needs_attention';
  writeSessionStatus(deps.db, {
    sessionId: sessionRow.id,
    status,
    closedAt: null,
    updatedAt: now,
  });
  cancelQuotaWaitControl(deps.db, sessionRow.id, now);
  cancelPendingOarSessionFollowups(deps.db, sessionRow.id);
  endMergeOfStopped(deps, sessionRow.id);
  closeOarWorkerCardsForSession(deps, sessionRow.id);
  cascadeStopParentHelpers(deps.db, sessionRow, now);
  if (delivered) {
    const timeoutMs = options.timeoutMs ?? STOP_ACK_TIMEOUT_MS;
    const timer = setTimeout(() => {
      try {
        expireStoppingSession(deps.db, sessionRow.id, { runEpoch: sessionRow.runEpoch });
      } catch {
        // Ignore callback failures if the server/database has already closed.
      }
    }, timeoutMs);
    timer.unref();
  }
  return { delivered, status };
}

function disposeOarWorker(
  deps: StopWorkerDeps,
  sessionRow: WorkerSessionStopRow,
  reason: string,
): { delivered: boolean; status: OarSessionStatus } {
  const now = nowMs();
  const delivered = sendOarWorkerControl(deps, sessionRow, 'dispose', {
    reason,
    offlineTolerant: true,
  });
  writeSessionStatus(deps.db, {
    sessionId: sessionRow.id,
    status: 'disposed',
    closedAt: now,
    updatedAt: now,
  });
  cancelQuotaWaitControl(deps.db, sessionRow.id, now);
  cancelPendingOarSessionFollowups(deps.db, sessionRow.id);
  endMergeOfStopped(deps, sessionRow.id);
  closeOarWorkerCardsForSession(deps, sessionRow.id);
  cascadeStopParentHelpers(deps.db, sessionRow, now);
  return { delivered, status: 'disposed' };
}

function stopOrSettleOfflineWorkerSession(
  deps: StopWorkerDeps,
  row: WorkerSessionStopRow & { teamId?: string },
  reason: string,
): void {
  const now = nowMs();
  if ((TURN_RUNNING_OAR_SESSION_STATUSES as readonly string[]).includes(row.status)) {
    const result = stopOarWorker(deps, row, reason);
    if (!result.delivered) {
      writeSessionStatus(deps.db, {
        sessionId: row.id,
        status: 'interrupted',
        closedAt: now,
        updatedAt: now,
      });
    }
  } else if (row.status === 'stopping') {
    const delivered = sendOarWorkerControl(deps, row, 'abort', {
      reason,
      offlineTolerant: true,
    });
    if (!delivered) {
      writeSessionStatus(deps.db, {
        sessionId: row.id,
        status: 'interrupted',
        closedAt: now,
        updatedAt: now,
      });
      cancelQuotaWaitControl(deps.db, row.id, now);
      cancelPendingOarSessionFollowups(deps.db, row.id);
      endMergeOfStopped(deps, row.id);
      closeOarWorkerCardsForSession(deps, row.id);
      cascadeStopParentHelpers(deps.db, row, now);
    }
  } else {
    const result = disposeOarWorker(deps, row, reason);
    if (!result.delivered && row.status !== 'warm_idle') {
      writeSessionStatus(deps.db, {
        sessionId: row.id,
        status: 'interrupted',
        closedAt: now,
        updatedAt: now,
      });
    }
  }
}

export const SUPERSEDED_SESSION_REASON = 'A newer run of this task replaced this session';

export const PROJECT_ARCHIVE_STOP_REASON = 'Project was archived';

export type ProjectWorkerMachineHub = Partial<NonNullable<OarSessionControlDeps['machineHub']>>;

export interface ProjectWorkerStopDeps {
  db: Db;
  hub?: { publish(teamId: string, frame: () => object): void };
  machineHub?: ProjectWorkerMachineHub;
  convHub?: BuildDeps['convHub'];
}

function asOarMachineChannel(
  machineHub?: ProjectWorkerMachineHub,
): OarSessionControlDeps['machineHub'] {
  if (
    machineHub !== undefined &&
    typeof machineHub.isConnected === 'function' &&
    typeof machineHub.sendToMachine === 'function'
  ) {
    return {
      isConnected: machineHub.isConnected.bind(machineHub),
      sendToMachine: machineHub.sendToMachine.bind(machineHub),
    };
  }
  return undefined;
}

export function stopProjectWorkerSessions(
  deps: ProjectWorkerStopDeps,
  teamId: string,
  projectId: string,
): string[] {
  const liveSessions = deps.db
    .selectDistinct({
      id: session.id,
      teamId: session.teamId,
      machineId: session.machineId,
      status: session.status,
      runEpoch: session.runEpoch,
    })
    .from(session)
    .leftJoin(todo, eq(todo.latestBuildId, session.id))
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
        or(eq(session.projectId, projectId), eq(todo.projectId, projectId)),
        notInArray(session.status, [...ENDED_OAR_SESSION_STATUSES]),
      ),
    )
    .all();

  const machineChannel = asOarMachineChannel(deps.machineHub);
  const controlDeps: Pick<BuildDeps, 'db' | 'convHub'> & OarSessionControlDeps = {
    db: deps.db,
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
    ...(machineChannel !== undefined ? { machineHub: machineChannel } : {}),
  };

  for (const row of liveSessions) {
    stopOrSettleOfflineWorkerSession(controlDeps, row, PROJECT_ARCHIVE_STOP_REASON);
  }

  const stoppedIds = liveSessions.map((row) => row.id);
  if (stoppedIds.length > 0) {
    const settledAt = nowMs();
    const linkedTodos = deps.db
      .select({ id: todo.id, phase: todo.phase, v: todo.v })
      .from(todo)
      .where(
        and(
          eq(todo.teamId, teamId),
          eq(todo.projectId, projectId),
          inArray(todo.latestBuildId, stoppedIds),
        ),
      )
      .all();
    for (const row of linkedTodos) {
      if (
        row.phase === 'done' ||
        row.phase === 'stopped' ||
        row.phase === 'closed' ||
        row.phase === 'todo'
      ) {
        continue;
      }
      writeTodoPhase(deps.db, {
        target: { todoId: row.id },
        phase: 'stopped',
        phaseAt: settledAt,
        nextVersion: row.v + 1,
      });
    }
    deps.hub?.publish(teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  }

  stopProjectTaskAppsIfLive(
    {
      db: deps.db,
      ...(machineChannel !== undefined ? { machineHub: machineChannel } : {}),
    },
    teamId,
    projectId,
  );
  const projectSessionIds = new Set<string>(stoppedIds);
  for (const row of deps.db
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.teamId, teamId), eq(session.projectId, projectId)))
    .all()) {
    projectSessionIds.add(row.id);
  }
  const projectTodoIds: string[] = [];
  for (const row of deps.db
    .select({ id: todo.id, latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(and(eq(todo.teamId, teamId), eq(todo.projectId, projectId)))
    .all()) {
    projectTodoIds.push(row.id);
    if (row.latestBuildId !== null) projectSessionIds.add(row.latestBuildId);
  }
  if (projectTodoIds.length > 0) {
    for (const run of deps.db
      .select({ runId: todoRun.runId })
      .from(todoRun)
      .where(inArray(todoRun.todoId, projectTodoIds))
      .all()) {
      projectSessionIds.add(run.runId);
    }
  }
  const remainingHelpers = deps.db
    .select({
      id: session.id,
      machineId: session.machineId,
      parentSessionId: session.parentSessionId,
      status: session.status,
    })
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'helper'),
        projectSessionIds.size > 0
          ? or(
              eq(session.projectId, projectId),
              inArray(session.parentSessionId, [...projectSessionIds]),
            )
          : eq(session.projectId, projectId),
        notInArray(session.status, [...ENDED_OAR_SESSION_STATUSES]),
      ),
    )
    .all();
  if (remainingHelpers.length > 0) {
    const helperNow = nowMs();
    const helperMachineIds = new Set<string>();
    const handledParents = new Set<string>();
    for (const helper of remainingHelpers) {
      projectSessionIds.add(helper.id);
      if (helper.machineId !== null) helperMachineIds.add(helper.machineId);
      if (helper.parentSessionId !== null && !handledParents.has(helper.parentSessionId)) {
        handledParents.add(helper.parentSessionId);
        cascadeStopHelpersForParent(deps.db, helper.parentSessionId, helperNow);
      } else if (helper.parentSessionId === null) {
        writeSessionStatus(deps.db, {
          sessionId: helper.id,
          status: helper.status === 'warm_idle' ? 'completed' : 'interrupted',
          closedAt: helperNow,
          updatedAt: helperNow,
          extra: { queuedAt: null },
        });
      }
    }
    for (const machineId of helperMachineIds) {
      promoteNextQueuedHelper(deps.db, { teamId, machineId, now: helperNow });
      notifyHelperSlotChange(deps.db, machineId);
    }
    deps.hub?.publish(teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  }
  if (projectSessionIds.size > 0) {
    const ids = [...projectSessionIds];
    cancelPendingOarSessionFollowups(deps.db, ids);
    closeSessionCardsForCleanup(
      { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
      ids,
      PROJECT_ARCHIVE_STOP_REASON,
    );
  }

  return stoppedIds;
}

export function retireSupersededWorkerSessions(
  deps: Pick<BuildDeps, 'db' | 'hub' | 'convHub' | 'oarWorkers'> & OarSessionControlDeps,
): string[] {
  const superseded = deps.db
    .select({
      id: session.id,
      teamId: session.teamId,
      machineId: session.machineId,
      status: session.status,
      runEpoch: session.runEpoch,
    })
    .from(session)
    .where(
      and(
        eq(session.kind, 'worker'),
        notInArray(session.status, [...ENDED_OAR_SESSION_STATUSES, 'stopping']),
        supersededSessionCondition,
      ),
    )
    .all();
  for (const row of superseded) {
    if ((TURN_RUNNING_OAR_SESSION_STATUSES as readonly string[]).includes(row.status))
      stopOarWorker(deps, row, SUPERSEDED_SESSION_REASON);
    else disposeOarWorker(deps, row, SUPERSEDED_SESSION_REASON);
    deps.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  }
  return superseded.map((row) => row.id);
}

function stoppableWorkerSessionForTodo(
  db: Db,
  row: { latestBuildId: string | null },
): ReturnType<typeof workerSessionForTodo> {
  const linked = workerSessionForTodo(db, row);
  return linked !== undefined && !isEndedOarSessionStatus(linked.status) ? linked : undefined;
}

type StopArchiveDeps = Pick<
  BuildDeps,
  'db' | 'hub' | 'convHub' | 'user' | 'commitEffects' | 'oarWorkers'
> &
  OarSessionControlDeps;

function stopLiveOarSession(
  deps: StopArchiveDeps,
  todoRow: TodoRow,
  by: StopAttribution,
  options: { settleTaskPhase: boolean; settleOffline?: boolean },
): boolean {
  const sessionRow = stoppableWorkerSessionForTodo(deps.db, todoRow);
  if (sessionRow === undefined) return false;
  if (options.settleOffline === true) {
    stopOrSettleOfflineWorkerSession(deps, sessionRow, by.reason);
  } else {
    stopOarWorker(deps, sessionRow, by.reason);
  }
  const { machineHub: _machineHub, ...todoDeps } = deps;
  const fallbackWatchThreadId =
    by.actor === 'person' && sessionRow.parentChiefThreadId === null
      ? firstActiveWatchThreadIdForTodo(deps.db, todoRow.teamId, todoRow.id)
      : null;
  if (
    options.settleTaskPhase &&
    todoRow.phase !== 'done' &&
    todoRow.phase !== 'stopped' &&
    todoRow.phase !== 'closed' &&
    todoRow.phase !== 'todo'
  ) {
    setTodoPhase(todoDeps, todoRow.id, 'stopped', {}, { cause: 'stop' });
  }
  if (by.actor === 'person') {
    notifyCoordinatorOfStoppedWorker(todoDeps, {
      todoId: todoRow.id,
      sessionId: sessionRow.id,
      parentChiefThreadId: sessionRow.parentChiefThreadId ?? fallbackWatchThreadId,
      reason: by.reason,
    });
  }
  return true;
}

export function endDeadBuildTurn(
  _deps: BuildDeps,
  _buildId: string,
  _now: number = nowMs(),
): boolean {
  return false;
}

export type StopAndMarkDoneResult = { state: 'ready' } | { state: 'stopping' };

export function prepareStopForDone(
  deps: BuildDeps,
  todoId: string,
  by: StopAttribution,
): StopAndMarkDoneResult {
  return prepareStopFor(deps, todoId, 'done', by);
}

export function stopActiveStepsAfterExit(
  deps: BuildDeps,
  todoId: string,
  by: StopAttribution,
): void {
  prepareStopFor(deps, todoId, 'exit', by);
}

function teardownTodoFollowupsAndMerge(
  deps: StopArchiveDeps,
  todoRow: Pick<TodoRow, 'id' | 'latestBuildId'>,
): void {
  cancelPendingOarFollowupsForTodo(deps.db, todoRow.id, todoRow.latestBuildId);
  if (todoRow.latestBuildId !== null) endMergeOfStopped(deps, todoRow.latestBuildId);
  stopTaskAppIfLive(deps, todoRow.id);
}

export function stopActiveStepsForArchive(
  deps: StopArchiveDeps,
  todoId: string,
  by: StopAttribution,
): void {
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (!todoRow) return;
  stopLiveOarSession(deps, todoRow, by, { settleTaskPhase: true, settleOffline: true });
  teardownTodoFollowupsAndMerge(deps, todoRow);
}

function prepareStopFor(
  deps: BuildDeps,
  todoId: string,
  after: 'done' | 'exit',
  by: StopAttribution,
): StopAndMarkDoneResult {
  const { db } = deps;
  const todoRow = db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (!todoRow) throw new NotFoundError(`todo ${todoId}`);
  if (todoRow.latestBuildId !== null && after === 'exit') {
    settleAfterStopPhase(deps, todoRow.latestBuildId);
  }
  stopLiveOarSession(deps, todoRow, by, { settleTaskPhase: false });
  teardownTodoFollowupsAndMerge(deps, todoRow);
  return { state: 'ready' };
}
