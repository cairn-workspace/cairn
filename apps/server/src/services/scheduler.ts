import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { machineOarWorkerInputEventSchema, type Scheduler, WAITING_PHASES } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import {
  build,
  chief,
  chiefThread,
  dueEvent,
  project,
  schedule,
  session,
  todo,
} from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { dispatchActionWakes, sweepExpiredActionProposals } from './action-proposals.js';
import {
  ATTACHMENT_GC_INTERVAL_MS,
  type GcLogger,
  sweepAttachmentBatches,
  sweepStepSessions,
  sweepUploadParts,
} from './attachment-gc.js';
import {
  admitAutomationTrigger,
  latestAutomationRun,
  markAutomationRunStarted,
  markAutomationRunWakeFailed,
} from './automation-pipeline.js';
import { releaseBlockedSteps } from './blockers.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  sendBuildSteer,
  startBuilds,
  sweepZombieQueuedTodos,
} from './builds.js';
import { fireDueChiefWakes, scheduleChiefThreadTurn, sweepAbandonedChiefSteps } from './chief.js';
import { sweepOverlongChiefTurns } from './chief-turns.js';
import { sweepIdleComposerDrafts } from './composer-drafts.js';
import { createDueRunner, type DueClock } from './due-events.js';
import { drainEffects, effectRegistry, reconcileEffects } from './external-effects.js';
import { projectOfTodo, repoDirFor } from './git.js';
import { dispatchHostedCleanup } from './hosted-cleanup.js';
import { MACHINE_STALE_OFFLINE_MS, sweepStaleMachines } from './machines.js';
import { purgeExpiredMemoryVersions } from './memory.js';
import { sweepFailedRetries } from './needs-you.js';
import {
  notificationAwayEventId,
  processNotificationAwayDue,
  registerNotificationDelivery,
  setNotificationClockListener,
} from './notification-router.js';
import { sweepIdleChiefUnread } from './notifications.js';
import { expireStalledStops } from './oar-stop-timeout.js';
import { dispatchOarWorker } from './oar-worker-dispatch.js';
import { handoffUnclaimedOwnershipWake, ownershipHandoffEventId } from './owner.js';
import { PhaseTransitionError } from './phase.js';
import { digestSlotDueAt, digestSlotsDue, sweepPushDigest } from './push.js';
import { sweepPendingPushAlerts } from './push-alerts.js';
import { sweepQuotaWaitSteps } from './quota-wait.js';
import { profileForStep } from './routing-rules.js';
import { sweepOfflineRunners } from './runner-offline.js';

export { DISPATCH_CIRCUIT_BREAK_FAILURES } from './schedules.js';

import {
  ARCHIVED_SCHEDULE_PAUSE_REASON,
  assertWorkerScheduleInterval,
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
  updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, nextRunAt);
  notifyScheduleClock(deps.db);
  return true;
}

export function reenableSchedule(
  deps: ScheduleDeps,
  id: string,
  now = nowMs(),
): typeof schedule.$inferSelect | null {
  const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (row === undefined) return null;
  const nextRunAt = isRecurring(row.kind)
    ? computeNextRunAt(row.kind, row.at, row.tz, now, row.cron)
    : isTriggerKind(row.kind)
      ? row.triggerSpec?.wait?.timeoutMs !== undefined
        ? now + row.triggerSpec.wait.timeoutMs
        : null
      : row.at !== null && row.at > now
        ? row.at
        : null;
  deps.db
    .update(schedule)
    .set({
      enabled: true,
      pausedReason: null,
      retryNotBefore: null,
      nextRunAt,
    })
    .where(eq(schedule.id, id))
    .run();
  notifyScheduleClock(deps.db);
  return deps.db.select().from(schedule).where(eq(schedule.id, id)).get() ?? null;
}

const INPUT_ACCEPTING_OAR_WORKER_STATUSES = new Set([
  'opening',
  'active',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
]);

const BUSY_OAR_WORKER_STATUSES = new Set([...INPUT_ACCEPTING_OAR_WORKER_STATUSES, 'stopping']);

function resolveScheduleOarCwd(
  projectRow: {
    id: string;
    name: string;
    teamId: string;
    localPath: string | null;
    repoKind: string | null;
    repoName: string | null;
  },
  reposDir: string | undefined,
  workspacesDir: string | undefined,
): string {
  const local = projectRow.localPath?.trim();
  if (local) return local;
  if (projectRow.repoKind === 'hosted' && projectRow.repoName && reposDir) {
    return repoDirFor(reposDir, projectRow.teamId, projectRow.repoName);
  }
  if ((projectRow.repoKind === null || projectRow.repoKind === 'none') && workspacesDir) {
    const dir = join(workspacesDir, 'projects', projectRow.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  throw new HttpError(
    409,
    `Project ${projectRow.name} (${projectRow.id}) has no localPath or hosted repository workspace for scheduled OAR dispatch.`,
  );
}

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
  deps: BuildDeps,
  opts: SchedulerOptions,
  gc?: AttachmentGcRun | null,
): Scheduler {
  registerNotificationDelivery(deps.db, deps.vapidKeys ?? null);
  const lastDigestRun = new Map<string, number>();
  let digestSweeping = false;
  let alertsSweeping = false;
  let effectsSweeping = false;
  let lastGcAt = 0;
  let lastSweepWallAt: number | null = null;
  let hostWokeAt = Number.NEGATIVE_INFINITY;
  const hostSleeps: Array<{ from: number; to: number }> = [];
  const sleptSince = (from: number): number =>
    hostSleeps.reduce((sum, nap) => sum + Math.max(0, nap.to - Math.max(nap.from, from)), 0);
  let gcImmediate: NodeJS.Immediate | null = null;
  let gcBatches: ReturnType<typeof sweepAttachmentBatches> | null = null;
  let dueStarted = false;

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
  const knownDisabled = new Set<string>();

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
    const triggerKind =
      row.kind === 'event' || row.kind === 'webhook'
        ? row.lastTriggerKey === null
          ? 'timeout'
          : row.kind
        : row.lastTriggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX) === true
          ? 'manual'
          : 'schedule';
    if (row.skipIfRunning && triggerKind !== 'manual' && targetIsBusy(row)) {
      if (isRecurring(row.kind)) updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, nextRunAt);
      else if (row.kind === 'once') {
        deps.db.update(schedule).set({ nextRunAt: null }).where(eq(schedule.id, row.id)).run();
      }
      notifyScheduleClock(deps.db);
      return;
    }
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
      now,
    });
    // A manual: key arms exactly one run-now fire. Consume it here so the next
    // periodic fire is classified as a schedule fire instead of a duplicate.
    const manualKey = row.lastTriggerKey;
    if (manualKey !== null && manualKey.startsWith(MANUAL_TRIGGER_KEY_PREFIX)) {
      deps.db
        .update(schedule)
        .set({ lastTriggerKey: null })
        .where(and(eq(schedule.id, row.id), eq(schedule.lastTriggerKey, manualKey)))
        .run();
    }
    if (admission.decision === 'skip') {
      if (isRecurring(row.kind)) updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, nextRunAt);
      else if (row.kind === 'once' || triggerKind === 'timeout') {
        deps.db
          .update(schedule)
          .set({ nextRunAt: null, ...(triggerKind === 'timeout' ? { enabled: false } : {}) })
          .where(eq(schedule.id, row.id))
          .run();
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
        recurring: isRecurring(row.kind),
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
      deps.db
        .update(schedule)
        .set({
          lastRunAt: now,
          lastRunStatus: 'started',
          lastRunError: null,
          retryNotBefore: null,
          lastRunStepId: worker.id,
          nextRunAt: wake.next,
        })
        .where(eq(schedule.id, row.id))
        .run();
      markAutomationRunStarted(deps.db, admission.run.id, worker.id, now);
    } else if (oar !== undefined) {
      const wsDir =
        (deps as { workspacesDir?: string; workspacesDirOf?: () => string }).workspacesDir ??
        (deps as { workspacesDirOf?: () => string }).workspacesDirOf?.();
      const cwd = resolveScheduleOarCwd(projectRow, deps.reposDir, wsDir);
      const profile = profileForStep(deps.db, todoRow, 'session');
      const targetMachineId =
        todoRow.routeOverride?.machineId ?? profile?.machineId ?? worker?.machineId ?? undefined;
      const dispatched = await dispatchOarWorker(oar, {
        prompt,
        cwd,
        ...(targetMachineId !== undefined ? { machineId: targetMachineId } : {}),
        clientMessageId: `schedule-${row.id}-${now}`,
        projectId: row.projectId,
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
        deps.db
          .update(schedule)
          .set({
            lastRunAt: now,
            lastRunStatus: 'started',
            lastRunError: null,
            retryNotBefore: null,
            lastRunStepId: dispatched.workerSessionId,
            nextRunAt: wake.next,
          })
          .where(eq(schedule.id, row.id))
          .run();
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
      const [started] = startBuilds(deps, {
        projectId: row.projectId,
        todoIds: [row.todoId],
        triggerSource: 'schedule',
        scheduledBy: row.createdBy,
        prompt: workerCreated ? prompt : row.prompt || undefined,
        schedule: {
          id: wake.id,
          expected: wake.expected,
          at: wake.at,
          next: wake.next,
          triggered: wake.triggered,
          ...(freshAtConfirm && buildId !== null ? { cancelConfirmBuildId: buildId } : {}),
        },
      });
      buildId = started?.id ?? null;
      markAutomationRunStarted(deps.db, admission.run.id, buildId, now);
    }
    if (row.kind === 'event' || row.kind === 'webhook' || triggerKind === 'timeout') {
      deps.db
        .update(schedule)
        .set({ enabled: false, nextRunAt: null })
        .where(eq(schedule.id, row.id))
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
        notifyScheduleTarget(deps, row, formatScheduleFailureNotice(reason));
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
    releaseBlockedSteps(deps);
    if (!hostSettling) sweepStaleMachines(deps);
    sweepOverlongChiefTurns(deps, now, sleptSince);
    if (!hostSettling) {
      sweepAbandonedChiefSteps(deps, now);
    }
    sweepZombieQueuedTodos(deps, now);
    sweepQuotaWaitSteps(deps, now);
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
    const nowForSync = clock.now();
    for (const row of deps.db.select().from(schedule).all()) {
      if (!row.enabled || row.pausedReason !== null) {
        knownDisabled.add(row.id);
        continue;
      }
      let effectiveNextRunAt = row.nextRunAt;
      if (
        knownDisabled.delete(row.id) &&
        effectiveNextRunAt !== null &&
        effectiveNextRunAt <= nowForSync
      ) {
        const updated = reenableSchedule(deps, row.id, nowForSync);
        effectiveNextRunAt = updated?.nextRunAt ?? null;
      }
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
      deps.db
        .delete(dueEvent)
        .where(inArray(dueEvent.id, ['poll:ci', 'poll:pr-watch']))
        .run();
      sweepExpiredActionProposals(deps.db, nowMs(), deps.convHub);
      dispatchActionWakes(deps);
      if (deps.reposDir) dispatchHostedCleanup(deps.db, deps.reposDir);
      setScheduleClockListener(deps.db, () => dueRunner.arm());
      setNotificationClockListener(deps.db, () => dueRunner.arm());
      ensureDue('sweep:main', 'sweep', opts.tickMs);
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
