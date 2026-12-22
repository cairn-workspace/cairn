import { machineOarWorkerInputEventSchema, type Scheduler, WAITING_PHASES } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  build,
  chief,
  chiefThread,
  dueEvent,
  project,
  schedule,
  session,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { dispatchActionWakes, sweepExpiredActionProposals } from '../actions/action-proposals.js';
import { drainEffects, effectRegistry, reconcileEffects } from '../actions/external-effects.js';
import {
  ATTACHMENT_GC_INTERVAL_MS,
  type GcLogger,
  sweepAttachmentBatches,
  sweepStepSessions,
  sweepUploadParts,
} from '../conversations/attachment-gc.js';
import { sweepIdleComposerDrafts } from '../conversations/composer-drafts.js';
import { sweepCoordinatorQuotaRetries } from '../coordinator/coordinator-quota-resume.js';
import { sweepOverlongChiefTurns } from '../coordinator/coordinator-turns.js';
import {
  fireDueChiefWakes,
  scheduleChiefThreadTurn,
  sweepAbandonedChiefSteps,
} from '../coordinator/service.js';
import { MACHINE_STALE_OFFLINE_MS, sweepStaleMachines } from '../machines/machines.js';
import { sweepOfflineRunners } from '../machines/runner-offline.js';
import { purgeExpiredMemoryVersions } from '../memory/memory.js';
import {
  notificationAwayEventId,
  processNotificationAwayDue,
  registerNotificationDelivery,
  setNotificationClockListener,
} from '../notifications/notification-router.js';
import { sweepIdleChiefUnread } from '../notifications/notifications.js';
import { digestSlotDueAt, digestSlotsDue, sweepPushDigest } from '../notifications/push.js';
import { sweepPendingPushAlerts } from '../notifications/push-alerts.js';
import { expireStalledStops } from '../oar/oar-stop-timeout.js';
import { dispatchOarWorker } from '../oar/oar-worker-dispatch.js';
import { projectOfTodo } from '../projects/git.js';
import { dispatchHostedCleanup } from '../projects/hosted-cleanup.js';
import { sweepWaitingTaskTests } from '../projects/main-catch-up.js';
import { sweepQuotaWaitSteps } from '../providers/quota-wait.js';
import { handoffUnclaimedOwnershipWake, ownershipHandoffEventId } from '../system/owner.js';
import { retireSupersededWorkerSessions } from '../tasks/build-stop.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  sendBuildSteer,
  sweepZombieQueuedTodos,
} from '../tasks/builds.js';
import { sweepFailedRetries } from '../tasks/needs-you.js';
import { PhaseTransitionError } from '../tasks/phase.js';
import { createPrAutoFixWatcher, PR_WATCH_INTERVAL_MS } from '../tasks/pr-autofix.js';
import { repairStrandedWorkerTodos } from '../tasks/stranded-todo-repair.js';
import { advanceMergeQueues } from '../tasks/task-ship.js';
import {
  admitAutomationTrigger,
  latestAutomationRun,
  markAutomationRunStarted,
  markAutomationRunWakeFailed,
  recordAutomationSkippedRunning,
} from './automation-pipeline.js';
import { createDueRunner, type DueClock } from './due-events.js';
import {
  ARCHIVED_SCHEDULE_PAUSE_REASON,
  assertWorkerScheduleInterval,
  clearManualTriggerKey,
  computeNextRunAt,
  dueSchedules,
  formatScheduleFailureNotice,
  isRecurring,
  isTriggerKind,
  isWorkerSchedule,
  MANUAL_TRIGGER_KEY_PREFIX,
  notifyScheduleClock,
  notifyScheduleTarget,
  pauseSchedule,
  recordScheduleFailure,
  repairStuckManualTriggerKeys,
  type ScheduleDeps,
  setScheduleClockListener,
  updateNextRunAtIfUnmoved,
  WORKER_SCHEDULE_MIN_INTERVAL_MS,
  workerScheduleRunHistory,
} from './schedules.js';

export const MISFIRE_COALESCE_WINDOW_MS = 12 * 60 * 60_000;

function scheduleArmedWhere(id: string, expectedNextRunAt: number | null) {
  return and(
    eq(schedule.id, id),
    eq(schedule.enabled, true),
    expectedNextRunAt === null
      ? isNull(schedule.nextRunAt)
      : eq(schedule.nextRunAt, expectedNextRunAt),
  );
}

function isScheduleStillArmed(db: Db, id: string, expectedNextRunAt: number | null): boolean {
  return (
    db
      .select({ id: schedule.id })
      .from(schedule)
      .where(scheduleArmedWhere(id, expectedNextRunAt))
      .get() !== undefined
  );
}

function recordDispatchedScheduleRun(
  db: Db,
  rowId: string,
  expectedNextRunAt: number | null,
  values: {
    readonly lastRunAt: number;
    readonly lastRunStepId: string;
    readonly nextRunAt: number | null;
  },
): void {
  const updated = db
    .update(schedule)
    .set({
      lastRunAt: values.lastRunAt,
      lastRunStatus: 'started',
      lastRunError: null,
      retryNotBefore: null,
      lastRunStepId: values.lastRunStepId,
      nextRunAt: values.nextRunAt,
    })
    .where(scheduleArmedWhere(rowId, expectedNextRunAt))
    .run();
  if (updated.changes === 0) {
    db.update(schedule)
      .set({
        lastRunAt: values.lastRunAt,
        lastRunStatus: 'started',
        lastRunError: null,
        retryNotBefore: null,
        lastRunStepId: values.lastRunStepId,
      })
      .where(eq(schedule.id, rowId))
      .run();
  }
}

export function applyMisfireCoalescing(
  deps: ScheduleDeps,
  row: typeof schedule.$inferSelect,
  now: number,
): boolean {
  if (row.nextRunAt === null) return false;
  const armedAt = Math.max(row.nextRunAt, row.createdAt ?? row.nextRunAt);
  const windowMs = row.missedRunWindowMs ?? MISFIRE_COALESCE_WINDOW_MS;
  if (now - armedAt <= windowMs) return false;
  let nextRunAt: number | null = null;
  if (isRecurring(row.kind)) {
    try {
      nextRunAt = computeNextRunAt(row.kind, row.at, row.tz, now, row.cron);
    } catch (err) {
      pauseSchedule(deps, row.id, err instanceof Error ? err.message : String(err));
      return true;
    }
  }
  deps.db
    .update(schedule)
    .set({
      lastRunStatus: 'skipped_expired',
      lastRunError: 'missed the run window',
      retryNotBefore: null,
    })
    .where(eq(schedule.id, row.id))
    .run();
  clearManualTriggerKey(deps, row.id, row.lastTriggerKey);
  updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, nextRunAt);
  notifyScheduleClock(deps.db);
  return true;
}

const INPUT_ACCEPTING_OAR_WORKER_STATUSES = new Set([
  'opening',
  'active',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
]);

const BUSY_OAR_WORKER_STATUSES = new Set([...INPUT_ACCEPTING_OAR_WORKER_STATUSES, 'stopping']);

export interface SchedulerOptions {
  tickMs: number;
  pushDigestTimes?: readonly string[];
  clock?: DueClock;
  logger?: {
    info?: (obj: object, msg?: string) => void;
    warn?: (obj: object, msg?: string) => void;
  };
}

export interface AttachmentGcRun {
  attachmentsDir: string;
  logger: GcLogger;
}

const SCHEDULE_GATE_PHASES: ReadonlySet<string> = new Set(WAITING_PHASES);

export const HOST_SLEEP_GAP_MS = 60_000;
const HOST_SLEEPS_KEPT = 64;

export function createScheduler(
  deps: BuildDeps & { isCoordinatorThreadActive?: (threadId: string) => boolean },
  opts: SchedulerOptions,
  gc?: AttachmentGcRun | null,
): Scheduler {
  registerNotificationDelivery(deps.db, deps.vapidKeys ?? null);
  const lastDigestRun = new Map<string, number>();
  let digestSweeping = false;
  let alertsSweeping = false;
  let effectsSweeping = false;
  let quotaWaitsSweeping = false;
  let strandedRepairing = false;
  let lastGcAt = 0;
  let lastSweepWallAt: number | null = null;
  let hostWokeAt = Number.NEGATIVE_INFINITY;
  const hostSleeps: Array<{ from: number; to: number }> = [];
  const sleptSince = (from: number): number =>
    hostSleeps.reduce((sum, nap) => sum + Math.max(0, nap.to - Math.max(nap.from, from)), 0);
  let gcImmediate: NodeJS.Immediate | null = null;
  let gcBatches: ReturnType<typeof sweepAttachmentBatches> | null = null;
  let dueStarted = false;
  const prAutoFixWatcher = createPrAutoFixWatcher(deps, {
    githubFetch: deps.githubFetch ?? fetch,
    ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
  });

  function advanceGc(): void {
    if (!gc || !gcBatches) return;
    try {
      if (gcBatches.next().done) {
        gcBatches = null;
        gcImmediate = null;
        return;
      }
      gcImmediate = setImmediate(advanceGc);
      gcImmediate.unref();
    } catch (err) {
      gcBatches = null;
      gcImmediate = null;
      gc.logger.info(
        { err: err instanceof Error ? err.message : String(err) },
        'attachment gc failed (scheduler continues)',
      );
    }
  }

  const firing = new Set<string>();

  async function fireSchedule(
    row: ReturnType<typeof dueSchedules>[number],
    now: number,
  ): Promise<void> {
    let nextRunAt: number | null = row.nextRunAt;
    if (isRecurring(row.kind)) {
      try {
        nextRunAt = computeNextRunAt(row.kind, row.at, row.tz, now, row.cron);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        pauseSchedule(deps, row.id, reason);
        notifyScheduleTarget(deps, row, formatScheduleFailureNotice(reason));
        return;
      }
    }
    const isManual = row.lastTriggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX) === true;
    const triggerKind = isManual
      ? 'manual'
      : row.kind === 'event' || row.kind === 'webhook'
        ? row.lastTriggerKey === null
          ? 'timeout'
          : row.kind
        : 'schedule';
    if (row.skipIfRunning && triggerKind !== 'manual' && targetIsBusy(row)) {
      recordAutomationSkippedRunning(deps.db, row, { triggerKind, now });
      deps.db
        .update(schedule)
        .set({ lastRunStatus: 'skipped_running', lastRunError: 'target is still running' })
        .where(eq(schedule.id, row.id))
        .run();
      updateNextRunAtIfUnmoved(
        deps,
        row.id,
        row.nextRunAt,
        isRecurring(row.kind) ? nextRunAt : null,
        { disable: !isRecurring(row.kind) && triggerKind === 'timeout' },
      );
      notifyScheduleClock(deps.db);
      return;
    }
    const wsDir =
      (deps as { workspacesDir?: string; workspacesDirOf?: () => string }).workspacesDir ??
      (deps as { workspacesDirOf?: () => string }).workspacesDirOf?.();
    const admission = await admitAutomationTrigger(deps.db, row, {
      triggerKind,
      runPrecheck: triggerKind !== 'manual',
      triggerKey:
        row.lastTriggerKey !== null && !row.lastTriggerKey.startsWith(MANUAL_TRIGGER_KEY_PREFIX)
          ? row.lastTriggerKey
          : row.lastTriggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX) === true
            ? row.lastTriggerKey
            : null,
      filterAlreadyEvaluated:
        row.kind === 'event' ||
        row.kind === 'webhook' ||
        triggerKind === 'manual' ||
        triggerKind === 'timeout',
      ...(typeof (deps as { dataDir?: unknown }).dataDir === 'string'
        ? { dataDir: (deps as unknown as { dataDir: string }).dataDir }
        : {}),
      ...(deps.reposDir !== undefined ? { reposDir: deps.reposDir } : {}),
      ...(wsDir !== undefined ? { workspacesDir: wsDir } : {}),
      now,
    });
    // A manual: key arms exactly one run-now fire. Consume it here so the next
    // periodic fire is classified as a schedule fire instead of a duplicate.
    clearManualTriggerKey(deps, row.id, row.lastTriggerKey);
    if (admission.decision === 'skip') {
      if (isRecurring(row.kind)) updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, nextRunAt);
      else {
        updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, null, {
          disable: triggerKind === 'timeout',
        });
      }
      if (admission.infrastructureError !== undefined) {
        recordScheduleFailure(deps, row.id, admission.infrastructureError, now);
      }
      notifyScheduleClock(deps.db);
      return;
    }
    if (row.chiefThreadId !== null) {
      const outcome = scheduleChiefThreadTurn(deps, {
        scheduleId: row.id,
        teamId: row.teamId,
        threadId: row.chiefThreadId,
        prompt: row.prompt,
        createdBy: row.createdBy,
        now,
        expectedNextRunAt: row.nextRunAt,
        nextRunAt: isRecurring(row.kind) ? nextRunAt : null,
        recurring:
          isRecurring(row.kind) ||
          (triggerKind === 'manual' && (row.kind === 'event' || row.kind === 'webhook')),
      });
      if (outcome === 'fired') {
        const stepped = deps.db.select().from(schedule).where(eq(schedule.id, row.id)).get();
        markAutomationRunStarted(deps.db, admission.run.id, stepped?.lastRunStepId ?? null, now);
      } else {
        markAutomationRunWakeFailed(
          deps.db,
          admission.run.id,
          `schedule target busy or unavailable (${outcome})`,
          now,
        );
      }
      notifyScheduleClock(deps.db);
      return;
    }
    if (!isScheduleStillArmed(deps.db, row.id, row.nextRunAt)) {
      markAutomationRunWakeFailed(
        deps.db,
        admission.run.id,
        'schedule paused or updated before dispatch',
        now,
      );
      notifyScheduleClock(deps.db);
      return;
    }
    if (row.todoId === null || row.projectId === null) {
      deps.db.delete(schedule).where(eq(schedule.id, row.id)).run();
      notifyScheduleClock(deps.db);
      return;
    }
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
    const projectRow = todoRow ? projectOfTodo(deps.db, todoRow) : undefined;
    if (
      !todoRow ||
      todoRow.teamId !== row.teamId ||
      todoRow.projectId !== row.projectId ||
      !projectRow ||
      projectRow.teamId !== row.teamId
    ) {
      deps.db.delete(schedule).where(eq(schedule.id, row.id)).run();
      return;
    }
    if (todoRow.archivedAt !== null) {
      pauseSchedule(deps, row.id, ARCHIVED_SCHEDULE_PAUSE_REASON);
      return;
    }
    const workerCreated = isWorkerSchedule(row.createdBy);
    const history = workerCreated ? workerScheduleRunHistory(deps, row.todoId) : null;
    if (workerCreated && history !== null) {
      if (SCHEDULE_GATE_PHASES.has(todoRow.phase)) {
        try {
          const next = isRecurring(row.kind)
            ? computeNextRunAt(row.kind, row.at, row.tz, now, row.cron)
            : now + WORKER_SCHEDULE_MIN_INTERVAL_MS;
          updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, next);
        } catch (err) {
          pauseSchedule(deps, row.id, err instanceof Error ? err.message : String(err));
        }
        return;
      }
      try {
        assertWorkerScheduleInterval(row, now, false);
      } catch (err) {
        pauseSchedule(deps, row.id, err instanceof Error ? err.message : String(err));
        return;
      }
      if (history.lastRunAt !== null && now - history.lastRunAt < WORKER_SCHEDULE_MIN_INTERVAL_MS) {
        updateNextRunAtIfUnmoved(
          deps,
          row.id,
          row.nextRunAt,
          history.lastRunAt + WORKER_SCHEDULE_MIN_INTERVAL_MS,
        );
        return;
      }
    }
    const prompt = workerCreated
      ? `Scheduled follow-up you set earlier:\n\n${row.prompt}`
      : row.prompt || 'Continue this task.';
    let buildId = todoRow.latestBuildId;
    const freshAtConfirm = !workerCreated && todoRow.phase === 'confirm';
    const wake = {
      id: row.id,
      createdBy: row.createdBy,
      at: now,
      expected: row.nextRunAt,
      next: isRecurring(row.kind) ? nextRunAt : null,
      triggered: isTriggerKind(row.kind),
    };
    const oar = deps.oarWorkers?.();
    const machineHub = deps.machineHub;
    const worker =
      buildId === null
        ? undefined
        : deps.db
            .select()
            .from(session)
            .where(and(eq(session.id, buildId), eq(session.kind, 'worker')))
            .get();
    const workerLive =
      worker !== undefined &&
      worker.machineId !== null &&
      machineHub !== undefined &&
      INPUT_ACCEPTING_OAR_WORKER_STATUSES.has(worker.status) &&
      machineHub.isConnected(worker.machineId);
    if (buildId !== null && !freshAtConfirm && workerLive) {
      if (worker === undefined || worker.machineId === null || machineHub === undefined) {
        throw new HttpError(409, 'Runner is offline.');
      }
      const sent = machineHub.sendToMachine(
        worker.machineId,
        machineOarWorkerInputEventSchema.parse({
          type: 'oar.worker.input',
          sessionId: worker.id,
          runEpoch: worker.runEpoch,
          text: prompt,
          clientMessageId: `schedule-${row.id}-${now}`,
        }),
      );
      if (!sent) throw new HttpError(409, 'Runner is offline.');
      recordDispatchedScheduleRun(deps.db, row.id, row.nextRunAt, {
        lastRunAt: now,
        lastRunStepId: worker.id,
        nextRunAt: wake.next,
      });
      markAutomationRunStarted(deps.db, admission.run.id, worker.id, now);
    } else if (oar !== undefined) {
      const targetMachineId = todoRow.routeOverride?.machineId ?? worker?.machineId ?? undefined;
      const dispatched = await dispatchOarWorker(oar, {
        prompt,
        ...(targetMachineId !== undefined ? { machineId: targetMachineId } : {}),
        clientMessageId: `schedule-${row.id}-${now}`,
        projectId: row.projectId,
        grantAttachmentTexts: [todoRow.spec],
        routeOverrideModel: todoRow.routeOverride?.model ?? null,
      });
      deps.db.transaction(() => {
        deps.db
          .update(todo)
          .set({
            latestBuildId: dispatched.workerSessionId,
            phase: 'building',
            phaseAt: now,
            lastRunAt: now,
            v: todoRow.v + 1,
          })
          .where(eq(todo.id, todoRow.id))
          .run();
        recordDispatchedScheduleRun(deps.db, row.id, row.nextRunAt, {
          lastRunAt: now,
          lastRunStepId: dispatched.workerSessionId,
          nextRunAt: wake.next,
        });
        if (freshAtConfirm && buildId !== null) {
          deps.db
            .update(build)
            .set({ errorMessage: 'Cancelled' })
            .where(eq(build.id, buildId))
            .run();
        }
      });
      markAutomationRunStarted(deps.db, admission.run.id, dispatched.workerSessionId, now);
      buildId = dispatched.workerSessionId;
    } else if (buildId !== null && !freshAtConfirm) {
      await sendBuildSteer(
        deps,
        buildId,
        { content: prompt },
        { afterTurn: true, human: false, schedule: wake },
      );
      markAutomationRunStarted(deps.db, admission.run.id, buildId, now);
    } else {
      throw new HttpError(503, 'Worker runtime is not available.');
    }
    if (triggerKind === 'manual' && (row.kind === 'event' || row.kind === 'webhook')) {
      deps.db
        .update(schedule)
        .set({ nextRunAt: null })
        .where(scheduleArmedWhere(row.id, wake.next))
        .run();
    } else if (row.kind === 'event' || row.kind === 'webhook' || triggerKind === 'timeout') {
      deps.db
        .update(schedule)
        .set({ enabled: false, nextRunAt: null })
        .where(scheduleArmedWhere(row.id, wake.next))
        .run();
    }
    notifyScheduleClock(deps.db);
  }

  function targetIsBusy(row: ReturnType<typeof dueSchedules>[number]): boolean {
    if (row.chiefThreadId !== null) {
      const thread = deps.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, row.chiefThreadId))
        .get();
      return thread?.activeRun != null;
    }
    if (row.todoId === null) return false;
    const task = deps.db
      .select({ latestBuildId: todo.latestBuildId })
      .from(todo)
      .where(eq(todo.id, row.todoId))
      .get();
    if (!task?.latestBuildId) return false;
    const activeWorker = deps.db
      .select({ status: session.status })
      .from(session)
      .where(and(eq(session.id, task.latestBuildId), eq(session.kind, 'worker')))
      .get();
    return activeWorker !== undefined && BUSY_OAR_WORKER_STATUSES.has(activeWorker.status);
  }

  function runSchedule(row: ReturnType<typeof dueSchedules>[number], now: number): Promise<void> {
    if (firing.has(row.id)) return Promise.resolve();
    if (!targetIsBusy(row) && applyMisfireCoalescing(deps, row, now)) return Promise.resolve();
    firing.add(row.id);
    return fireSchedule(row, now)
      .catch((err: unknown) => {
        const current = deps.db.select().from(schedule).where(eq(schedule.id, row.id)).get();
        if (
          !current?.enabled ||
          current.lastRunStepId !== row.lastRunStepId ||
          current.nextRunAt !== row.nextRunAt
        )
          return;
        const task =
          row.todoId === null
            ? undefined
            : deps.db.select({ phase: todo.phase }).from(todo).where(eq(todo.id, row.todoId)).get();
        if (isWorkerSchedule(row.createdBy) && task && SCHEDULE_GATE_PHASES.has(task.phase)) {
          updateNextRunAtIfUnmoved(
            deps,
            row.id,
            row.nextRunAt,
            isRecurring(row.kind)
              ? computeNextRunAt(row.kind, row.at, row.tz, now, row.cron)
              : now + WORKER_SCHEDULE_MIN_INTERVAL_MS,
          );
          return;
        }
        if (
          !isWorkerSchedule(row.createdBy) &&
          (err instanceof BuildContinuationPhaseError || err instanceof PhaseTransitionError)
        ) {
          if (isRecurring(row.kind))
            updateNextRunAtIfUnmoved(
              deps,
              row.id,
              row.nextRunAt,
              computeNextRunAt(row.kind, row.at, row.tz, now, row.cron),
            );
          else if (!isTriggerKind(row.kind))
            deps.db
              .update(schedule)
              .set({
                nextRunAt: null,
                lastRunStatus: 'skipped',
                lastRunError: err.message,
                retryNotBefore: null,
              })
              .where(eq(schedule.id, row.id))
              .run();
          return;
        }
        const reason = err instanceof Error ? err.message : String(err);
        const latestRun = latestAutomationRun(deps.db, { scheduleId: row.id });
        if (latestRun !== undefined && latestRun.finishedAt === null) {
          markAutomationRunWakeFailed(deps.db, latestRun.id, reason, now);
        }
        recordScheduleFailure(deps, row.id, reason, now);
        process.stderr.write(`Schedule ${row.id} failed: ${reason}\n`);
      })
      .catch(() => {
        process.stderr.write(`Schedule ${row.id} failure could not be recorded\n`);
      })
      .finally(() => firing.delete(row.id));
  }

  function runTick(now: number): Promise<void> {
    const wall = nowMs();
    if (lastSweepWallAt !== null && wall - lastSweepWallAt > opts.tickMs + HOST_SLEEP_GAP_MS) {
      hostWokeAt = wall;
      hostSleeps.push({ from: lastSweepWallAt + opts.tickMs, to: wall });
      if (hostSleeps.length > HOST_SLEEPS_KEPT) hostSleeps.shift();
    }
    lastSweepWallAt = wall;
    const hostSettling = wall - hostWokeAt < MACHINE_STALE_OFFLINE_MS;
    sweepExpiredActionProposals(deps.db, now, deps.convHub);
    dispatchActionWakes(deps);
    if (deps.reposDir) dispatchHostedCleanup(deps.db, deps.reposDir, now);
    const pending: Promise<void>[] = [];
    if (!alertsSweeping) {
      alertsSweeping = true;
      void sweepPendingPushAlerts(deps.db, undefined, now)
        .catch(() => {
          process.stderr.write('Push alert recovery failed\n');
        })
        .finally(() => {
          alertsSweeping = false;
        });
    }
    if (!effectsSweeping) {
      effectsSweeping = true;
      void (async () => {
        await reconcileEffects(deps.db, effectRegistry, now);
        await drainEffects(deps.db, effectRegistry, { now });
      })()
        .catch(() => {
          process.stderr.write('External effects recovery failed\n');
        })
        .finally(() => {
          effectsSweeping = false;
        });
    }
    for (const row of dueSchedules(deps, now)) pending.push(runSchedule(row, now));
    sweepIdleChiefUnread(deps, now);
    fireDueChiefWakes(deps, now);
    sweepCoordinatorQuotaRetries(deps, now);
    if (!hostSettling) sweepStaleMachines(deps);
    sweepOverlongChiefTurns(deps, now, sleptSince);
    if (!hostSettling) {
      sweepAbandonedChiefSteps(deps, now);
    }
    sweepZombieQueuedTodos(deps, now);
    const oarWorkers = deps.oarWorkers?.();
    if (oarWorkers !== undefined) {
      advanceMergeQueues(oarWorkers);
      sweepWaitingTaskTests(oarWorkers, now);
    }
    retireSupersededWorkerSessions(deps);
    if (oarWorkers !== undefined && !strandedRepairing) {
      strandedRepairing = true;
      pending.push(
        repairStrandedWorkerTodos(
          {
            db: deps.db,
            hub: deps.hub,
            user: deps.user,
            ...(deps.machineHub !== undefined ? { machineHub: deps.machineHub } : {}),
            ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
            store: oarWorkers.store,
            ...(oarWorkers.dataDir !== undefined ? { dataDir: oarWorkers.dataDir } : {}),
            ...(deps.attachmentsDir !== undefined ? { attachmentsDir: deps.attachmentsDir } : {}),
            dispatchDeps: oarWorkers,
          },
          now,
        )
          .then(() => undefined)
          .catch(() => {
            process.stderr.write('Stranded task repair failed\n');
          })
          .finally(() => {
            strandedRepairing = false;
          }),
      );
    }
    if (!quotaWaitsSweeping) {
      quotaWaitsSweeping = true;
      pending.push(
        sweepQuotaWaitSteps(deps, now)
          .then(() => undefined)
          .catch(() => {
            process.stderr.write('Quota wait sweep failed\n');
          })
          .finally(() => {
            quotaWaitsSweeping = false;
          }),
      );
    }
    if (!hostSettling) sweepOfflineRunners(deps, now);
    expireStalledStops(deps.db, { now });
    void sweepFailedRetries(deps).catch(() => {});
    const digestTimes = opts.pushDigestTimes ?? [];
    if (digestTimes.length > 0 && !digestSweeping) {
      const due = digestSlotsDue(now, digestTimes, lastDigestRun);
      if (due.length > 0) {
        for (const slot of due) {
          const at = digestSlotDueAt(now, slot);
          if (at !== null) lastDigestRun.set(slot, at);
        }
        digestSweeping = true;
        void sweepPushDigest(deps.db, deps.vapidKeys ?? null)
          .catch(() => {})
          .finally(() => {
            digestSweeping = false;
          });
      }
    }
    if (
      gc !== undefined &&
      gc !== null &&
      gcBatches === null &&
      now - lastGcAt >= ATTACHMENT_GC_INTERVAL_MS
    ) {
      lastGcAt = now;
      try {
        gcBatches = sweepAttachmentBatches(
          { db: deps.db, attachmentsDir: gc.attachmentsDir, logger: gc.logger },
          now,
        );
        sweepIdleComposerDrafts(deps.db, now);
        purgeExpiredMemoryVersions(deps.db, now);
        advanceGc();
        sweepStepSessions(
          { db: deps.db, attachmentsDir: gc.attachmentsDir, logger: gc.logger },
          now,
        );
        sweepUploadParts({ attachmentsDir: gc.attachmentsDir, logger: gc.logger }, now);
      } catch (err) {
        gc.logger.info(
          { err: err instanceof Error ? err.message : String(err) },
          'attachment gc failed (scheduler continues)',
        );
      }
    }
    return Promise.all(pending).then(() => undefined);
  }

  function tick(now = nowMs()): Promise<void> {
    try {
      return runTick(now);
    } catch (err) {
      process.stderr.write(
        `Scheduler tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return Promise.resolve();
    }
  }

  const clock: DueClock = opts.clock ?? {
    now: nowMs,
    setTimer(callback, delayMs) {
      const handle = setTimeout(() => void callback(), delayMs);
      handle.unref?.();
      return handle;
    },
    clearTimer(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
  function scheduleDeadline(row: { nextRunAt: number; retryNotBefore: number | null }): number {
    if (row.retryNotBefore !== null && row.retryNotBefore > row.nextRunAt)
      return row.retryNotBefore;
    return row.nextRunAt;
  }

  function archivedProject(projectId: string | null): boolean {
    if (projectId === null) return false;
    const projectRow = deps.db.select().from(project).where(eq(project.id, projectId)).get();
    return projectRow?.archivedAt != null;
  }

  function syncDueSources(): void {
    const liveSchedules = new Set<string>();
    for (const row of deps.db.select().from(schedule).all()) {
      if (!row.enabled || row.pausedReason !== null) {
        continue;
      }
      const effectiveNextRunAt = row.nextRunAt;
      if (effectiveNextRunAt === null || archivedProject(row.projectId)) continue;
      const id = `schedule:${row.id}`;
      liveSchedules.add(id);
      const deadline = scheduleDeadline({
        nextRunAt: effectiveNextRunAt,
        retryNotBefore: row.retryNotBefore,
      });
      const existing = deps.db.select().from(dueEvent).where(eq(dueEvent.id, id)).get();
      const now = clock.now();
      const deferred = existing !== undefined && deadline <= now && existing.dueAt > now;
      if (!deferred && (!existing || existing.dueAt !== deadline)) {
        dueRunner.upsert({ id, kind: 'schedule', dueAt: deadline });
      }
    }
    for (const event of deps.db.select().from(dueEvent).all()) {
      if (event.kind === 'schedule' && !liveSchedules.has(event.id)) {
        deps.db.delete(dueEvent).where(eq(dueEvent.id, event.id)).run();
      }
    }
    let wakeAt: number | null = null;
    for (const row of deps.db.select().from(chief).all()) {
      for (const wake of row.wakes) {
        const at = wake.at;
        if (typeof at !== 'number') continue;
        if (wakeAt === null || at < wakeAt) wakeAt = at;
      }
    }
    if (wakeAt === null) {
      deps.db.delete(dueEvent).where(eq(dueEvent.id, 'wake:next')).run();
      return;
    }
    const existingWake = deps.db.select().from(dueEvent).where(eq(dueEvent.id, 'wake:next')).get();
    const now = clock.now();
    const backedOff =
      existingWake !== undefined && existingWake.attempts > 0 && existingWake.dueAt > now;
    if (
      !backedOff &&
      (!existingWake ||
        wakeAt < existingWake.dueAt ||
        (existingWake.attempts === 0 && existingWake.dueAt !== wakeAt))
    ) {
      dueRunner.upsert({ id: 'wake:next', kind: 'wake', dueAt: wakeAt });
    }
  }

  const dueRunner = createDueRunner(
    deps.db,
    clock,
    {
      sweep: (_event, now) => runTick(now),
      'pr-watch': async (_event, now) => {
        await prAutoFixWatcher.sweep(now);
        return { rescheduleAt: now + PR_WATCH_INTERVAL_MS };
      },
      schedule: async (event, now) => {
        const id = event.id.slice('schedule:'.length);
        const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
        if (!row?.enabled || row.nextRunAt === null || archivedProject(row.projectId)) {
          return { rescheduleAt: null };
        }
        if (row.retryNotBefore !== null && row.retryNotBefore > now) {
          return { rescheduleAt: row.retryNotBefore };
        }
        if (row.nextRunAt > now) return { rescheduleAt: row.nextRunAt };
        await runSchedule(row, now);
        const after = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
        if (!after?.enabled || after.nextRunAt === null || archivedProject(after.projectId)) {
          return { rescheduleAt: null };
        }
        if (after.retryNotBefore !== null && after.retryNotBefore > now) {
          return { rescheduleAt: Math.max(after.nextRunAt, after.retryNotBefore) };
        }
        if (after.nextRunAt <= now) return { rescheduleAt: now + opts.tickMs };
        return { rescheduleAt: after.nextRunAt };
      },
      'ownership-handoff': (event, now) => {
        const prefix = ownershipHandoffEventId('');
        if (!event.id.startsWith(prefix)) return { rescheduleAt: null };
        return {
          rescheduleAt: handoffUnclaimedOwnershipWake(deps, event.id.slice(prefix.length), now),
        };
      },
      'notification-away': (event, now) => {
        const prefix = notificationAwayEventId('');
        if (!event.id.startsWith(prefix)) return { rescheduleAt: null };
        return processNotificationAwayDue(deps, event.id.slice(prefix.length), now);
      },
      wake: (_event, now) => {
        fireDueChiefWakes(deps, now);
        return { rescheduleAt: null };
      },
    },
    syncDueSources,
  );

  function ensureDue(id: string, kind: string, intervalMs: number): void {
    const existing = deps.db.select().from(dueEvent).where(eq(dueEvent.id, id)).get();
    if (existing) return;
    dueRunner.upsert({ id, kind, dueAt: clock.now(), intervalMs });
  }

  return {
    tick,
    start() {
      if (dueStarted) return;
      dueStarted = true;
      repairStuckManualTriggerKeys(deps.db);
      deps.db.delete(dueEvent).where(eq(dueEvent.id, 'gc:coordinator-snapshots')).run();
      deps.db.delete(dueEvent).where(eq(dueEvent.id, 'poll:ci')).run();
      sweepExpiredActionProposals(deps.db, nowMs(), deps.convHub);
      dispatchActionWakes(deps);
      if (deps.reposDir) dispatchHostedCleanup(deps.db, deps.reposDir);
      setScheduleClockListener(deps.db, () => dueRunner.arm());
      setNotificationClockListener(deps.db, () => dueRunner.arm());
      ensureDue('sweep:main', 'sweep', opts.tickMs);
      ensureDue('poll:pr-watch', 'pr-watch', PR_WATCH_INTERVAL_MS);
      dueRunner.arm();
    },
    stop() {
      dueStarted = false;
      setScheduleClockListener(deps.db, null);
      setNotificationClockListener(deps.db, null);
      dueRunner.stop();
      if (gcImmediate !== null) clearImmediate(gcImmediate);
      gcImmediate = null;
      gcBatches = null;
    },
  };
}
