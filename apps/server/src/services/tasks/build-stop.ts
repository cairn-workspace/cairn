import type { OarSessionStatus, StepKind } from '@cairn/shared';
import {
  ENDED_OAR_SESSION_STATUSES,
  isEndedOarSessionStatus,
  NOTHING_TO_STOP,
  SSE_EVENT_TYPES,
  STOP_MESSAGE,
  type StopAttribution,
  TURN_RUNNING_OAR_SESSION_STATUSES,
} from '@cairn/shared';
import { and, eq, inArray, notInArray, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, session, todo, todoRun } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { closeOarWorkerCardsForSession } from '../oar/oar-control-plane-hooks.js';
import { expireStoppingSession, STOP_ACK_TIMEOUT_MS } from '../oar/oar-stop-timeout.js';
import { cancelPendingOarSessionFollowups } from '../oar/oar-worker-dispatch.js';
import { notifyCoordinatorOfStoppedWorker } from '../oar/oar-worker-todo-sync.js';
import { supersededSessionCondition } from '../oar/superseded-session.js';
import { cancelQuotaWaitControl } from '../providers/quota-classifier.js';
import { type BuildDeps, publishBuild } from './build-core.js';
import {
  hasLeftExecution,
  landReservedPhase,
  releaseUnissuedMergeAdmission,
  settleAfterStopPhase,
} from './build-stop-phase.js';
import {
  liveWorkerSessionForBuild,
  type OarSessionControlDeps,
  sendOarWorkerControl,
  workerSessionForBuild,
  workerSessionForTodo,
} from './queued-send.js';
import { automaticRetryOwed } from './retry-policy.js';
import { stopTaskAppIfLive } from './task-apps.js';
import { endMergeOfStoppedSession } from './task-ship.js';
import { setTodoPhase } from './todos.js';

export { hasLeftExecution, landReservedPhase, releaseUnissuedMergeAdmission, settleAfterStopPhase };

type BuildRow = typeof build.$inferSelect;
type TodoRow = typeof todo.$inferSelect;

function recordStop(db: Db, buildId: string, by: StopAttribution): void {
  db.update(build)
    .set({ stop: { ...by, at: nowMs() } })
    .where(eq(build.id, buildId))
    .run();
}

type WorkerSessionStopRow = Pick<
  typeof session.$inferSelect,
  'id' | 'machineId' | 'status' | 'runEpoch'
>;

type StopWorkerDeps = Pick<BuildDeps, 'db' | 'convHub' | 'oarWorkers'> & OarSessionControlDeps;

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
  deps.db
    .update(session)
    .set({ status, closedAt: null, updatedAt: now })
    .where(eq(session.id, sessionRow.id))
    .run();
  cancelQuotaWaitControl(deps.db, sessionRow.id, now);
  cancelPendingOarSessionFollowups(deps.db, sessionRow.id);
  endMergeOfStopped(deps, sessionRow.id);
  closeOarWorkerCardsForSession(deps, sessionRow.id);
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
  deps.db
    .update(session)
    .set({ status: 'disposed', closedAt: now, updatedAt: now })
    .where(eq(session.id, sessionRow.id))
    .run();
  cancelQuotaWaitControl(deps.db, sessionRow.id, now);
  cancelPendingOarSessionFollowups(deps.db, sessionRow.id);
  endMergeOfStopped(deps, sessionRow.id);
  closeOarWorkerCardsForSession(deps, sessionRow.id);
  return { delivered, status: 'disposed' };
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
    const now = nowMs();
    if ((TURN_RUNNING_OAR_SESSION_STATUSES as readonly string[]).includes(row.status)) {
      const result = stopOarWorker(controlDeps, row, PROJECT_ARCHIVE_STOP_REASON);
      if (!result.delivered) {
        deps.db
          .update(session)
          .set({ status: 'interrupted', closedAt: now, updatedAt: now })
          .where(eq(session.id, row.id))
          .run();
      }
    } else if (row.status === 'stopping') {
      const delivered = sendOarWorkerControl(controlDeps, row, 'abort', {
        reason: PROJECT_ARCHIVE_STOP_REASON,
        offlineTolerant: true,
      });
      if (!delivered) {
        deps.db
          .update(session)
          .set({ status: 'interrupted', closedAt: now, updatedAt: now })
          .where(eq(session.id, row.id))
          .run();
        cancelQuotaWaitControl(deps.db, row.id, now);
        cancelPendingOarSessionFollowups(deps.db, row.id);
        closeOarWorkerCardsForSession(controlDeps, row.id);
      }
    } else {
      const result = disposeOarWorker(controlDeps, row, PROJECT_ARCHIVE_STOP_REASON);
      if (!result.delivered) {
        deps.db
          .update(session)
          .set({ status: 'interrupted', closedAt: now, updatedAt: now })
          .where(eq(session.id, row.id))
          .run();
      }
    }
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
      deps.db
        .update(todo)
        .set({ phase: 'stopped', phaseAt: settledAt, v: row.v + 1 })
        .where(eq(todo.id, row.id))
        .run();
    }
    deps.hub?.publish(teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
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

function stoppableWorkerSessionForBuild(
  db: Db,
  buildRow: { id: string; todoId?: string },
): ReturnType<typeof workerSessionForBuild> {
  const row = workerSessionForBuild(db, buildRow);
  return row !== undefined && !isEndedOarSessionStatus(row.status) ? row : undefined;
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
  options: { buildRow?: BuildRow; settleTaskPhase: boolean },
): boolean {
  const sessionRow =
    options.buildRow !== undefined
      ? stoppableWorkerSessionForBuild(deps.db, options.buildRow)
      : stoppableWorkerSessionForTodo(deps.db, todoRow);
  if (sessionRow === undefined) return false;
  stopOarWorker(deps, sessionRow, by.reason);
  const { machineHub: _machineHub, ...todoDeps } = deps;
  if (options.buildRow !== undefined) {
    recordStop(deps.db, options.buildRow.id, by);
    if (options.buildRow.errorMessage === null) {
      deps.db
        .update(build)
        .set({ errorMessage: STOP_MESSAGE })
        .where(eq(build.id, options.buildRow.id))
        .run();
    }
    const fresh = deps.db.select().from(build).where(eq(build.id, options.buildRow.id)).get();
    if (fresh) publishBuild(todoDeps, fresh);
  }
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
      parentChiefThreadId: sessionRow.parentChiefThreadId,
      reason: by.reason,
    });
  }
  return true;
}

export function requestStop(
  deps: BuildDeps,
  buildId: string,
  _body: { discard: boolean },
  by: StopAttribution,
): { delegated: boolean } {
  const { db } = deps;
  const buildRow = db.select().from(build).where(eq(build.id, buildId)).get();
  if (!buildRow) throw new NotFoundError(`build ${buildId}`);
  const todoRow = db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (
    todoRow !== undefined &&
    stopLiveOarSession(deps, todoRow, by, { buildRow, settleTaskPhase: true })
  ) {
    return { delegated: false };
  }
  if (cancelScheduledRetry(deps, buildRow, by)) return { delegated: false };
  throw new HttpError(409, 'no live OAR execution on this build', NOTHING_TO_STOP);
}

function cancelScheduledRetry(deps: BuildDeps, buildRow: BuildRow, by: StopAttribution): boolean {
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (todoRow?.latestBuildId !== buildRow.id || todoRow.phase !== 'failed') return false;
  if (!automaticRetryOwed(deps.db, buildRow)) return false;
  recordStop(deps.db, buildRow.id, by);
  deps.db.update(build).set({ retryNextAt: null }).where(eq(build.id, buildRow.id)).run();
  setTodoPhase(deps, todoRow.id, 'stopped', {}, { cause: 'stop' });
  const stoppedBuild = deps.db.select().from(build).where(eq(build.id, buildRow.id)).get();
  if (stoppedBuild) publishBuild(deps, stoppedBuild);
  return true;
}

export function requestBackgroundTaskStop(deps: BuildDeps, buildId: string, taskId: string): void {
  const sessionRow = liveWorkerSessionForBuild(deps.db, { id: buildId });
  if (sessionRow === undefined) {
    throw new HttpError(409, 'no live OAR execution on this build', NOTHING_TO_STOP);
  }
  sendOarWorkerControl(deps, sessionRow, 'stopTask', { taskId });
}

export function applyStoppedStep(_deps: BuildDeps, stepId: string): void {
  void stepId;
}

export function releaseZombieQueued(
  deps: BuildDeps,
  buildRow: BuildRow,
  todoRow: TodoRow,
  by: StopAttribution,
): void {
  const { db } = deps;
  if (todoRow.archivedAt !== null || todoRow.phase !== 'queued') return;
  recordStop(db, buildRow.id, by);
  if (buildRow.errorMessage === null) {
    db.update(build).set({ errorMessage: STOP_MESSAGE }).where(eq(build.id, buildRow.id)).run();
  }
  const fresh = db.select().from(build).where(eq(build.id, buildRow.id)).get();
  if (fresh) publishBuild(deps, fresh);
  setTodoPhase(deps, todoRow.id, 'stopped', {}, { cause: 'stop' });
}

export function cancelBuild(
  deps: BuildDeps,
  buildId: string,
  by: StopAttribution,
): 'stopped' | 'delegated' | 'released' | 'not-found' {
  const { db } = deps;
  const buildRow = db.select().from(build).where(eq(build.id, buildId)).get();
  if (buildRow) {
    const todoRow = db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
    if (!todoRow) return 'released';
    if (stopLiveOarSession(deps, todoRow, by, { buildRow, settleTaskPhase: true })) {
      return 'stopped';
    }
    releaseZombieQueued(deps, buildRow, todoRow, by);
    return 'released';
  }
  const todoRow = db.select().from(todo).where(eq(todo.latestBuildId, buildId)).get();
  if (todoRow && stopLiveOarSession(deps, todoRow, by, { settleTaskPhase: true })) {
    return 'stopped';
  }
  return 'not-found';
}

export function stopStepKeepPhase(_deps: BuildDeps, stepId: string): void {
  void stepId;
}

export function endDeadBuildTurn(
  _deps: BuildDeps,
  _buildId: string,
  _now: number = nowMs(),
): boolean {
  return false;
}

export function stopUnclaimedGateSteps(_deps: BuildDeps, _buildId: string): StepKind[] {
  return [];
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
  const sessionIds = deps.db
    .select({ id: todoRun.runId })
    .from(todoRun)
    .where(eq(todoRun.todoId, todoRow.id))
    .all()
    .map((run) => run.id);
  if (todoRow.latestBuildId !== null) sessionIds.push(todoRow.latestBuildId);
  cancelPendingOarSessionFollowups(deps.db, sessionIds);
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
  stopLiveOarSession(deps, todoRow, by, { settleTaskPhase: true });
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
