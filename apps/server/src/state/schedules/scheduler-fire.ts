import {
  automationTriggerName,
  automationTriggerRule,
  buildAutomationTriggerMessageContent,
  chiefAutomationThreadId,
  INPUT_ACCEPTING_OAR_WORKER_STATUSES,
  machineOarWorkerInputEventSchema,
  WAITING_PHASES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, schedule, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { liveCoordinatorInputs } from '../../runtime/coordinator/coordinator-inputs.js';
import { hasPendingTaskCard } from '../../runtime/coordinator/coordinator-question-store.js';
import { scheduleChiefThreadTurn } from '../../runtime/coordinator/service.js';
import { dispatchOarWorker } from '../../runtime/oar/oar-worker-dispatch.js';
import { formatCrossBoundaryIngress } from '../../runtime/security/ingress-trust.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  sendBuildSteer,
} from '../../runtime/tasks/builds.js';
import { PhaseTransitionError, restsOnResult } from '../../runtime/tasks/phase.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { projectOfTodo } from '../../state/projects/git.js';
import { resolveAutomationModelChoice } from './automation-conversation.js';
import {
  admitAutomationTrigger,
  latestAutomationRun,
  markAutomationRunStarted,
  markAutomationRunWakeFailed,
  recordAutomationSkippedRunning,
} from './automation-pipeline.js';
import {
  formatPrSubscriptionWakePrompt,
  type PrSubscriptionBatch,
  parsePrSubscriptionBatch,
} from './pr-subscription.js';
import { parsePrUnmergeablePayload } from './pr-unmergeable.js';
import { isScheduleTargetRunning } from './schedule-crud.js';
import {
  ARCHIVED_SCHEDULE_PAUSE_REASON,
  assertWorkerScheduleInterval,
  clearManualTriggerKey,
  computeNextRunAt,
  type dueSchedules,
  formatScheduleFailureNotice,
  isRecurring,
  isTriggerKind,
  isWorkerSchedule,
  MANUAL_TRIGGER_KEY_PREFIX,
  notifyScheduleClock,
  notifyScheduleTarget,
  pauseSchedule,
  recordScheduleFailure,
  type ScheduleDeps,
  updateNextRunAtIfUnmoved,
  WORKER_SCHEDULE_MIN_INTERVAL_MS,
  workerScheduleRunHistory,
} from './schedules.js';
import {
  formatScriptProbeWakePrompt,
  parseScriptProbePayload,
  stopScriptWatchOnMachine,
} from './script-watch.js';
import { injectCoordinatorWakeSnapshot } from './wake-state-snapshot.js';
import { shouldDisableScheduleAfterFire } from './wake-tools.js';

export const MISFIRE_COALESCE_WINDOW_MS = 12 * 60 * 60_000;

export type SchedulerDeps = BuildDeps & {
  isCoordinatorThreadActive?: (threadId: string) => boolean;
};

export type DueScheduleRow = ReturnType<typeof dueSchedules>[number];

const SCHEDULE_GATE_PHASES: ReadonlySet<string> = new Set(WAITING_PHASES);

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

function formatScheduleWakePrompt(
  row: Pick<DueScheduleRow, 'kind' | 'lastWebhookPayload' | 'triggerSpec'>,
  triggerKind: string,
  basePrompt: string,
): { prompt: string; prBatch: PrSubscriptionBatch | null; keepEnabled?: boolean } {
  const prSub = row.triggerSpec?.prSubscription;
  if (row.kind === 'event' && prSub !== undefined) {
    const prBatch = parsePrSubscriptionBatch(row.lastWebhookPayload);
    if (prBatch !== null) {
      const limitReached = prSub.wakeCount + 1 >= prSub.maxWakes;
      return {
        prompt: formatPrSubscriptionWakePrompt(basePrompt, prSub, prBatch, limitReached),
        prBatch,
      };
    }
  }
  if (row.kind === 'event' && prSub === undefined) {
    const unmergeable = parsePrUnmergeablePayload(row.lastWebhookPayload);
    if (unmergeable !== null) {
      return {
        prompt: unmergeable.reason,
        prBatch: null,
        keepEnabled: true,
      };
    }
  }
  const scriptProbe = row.triggerSpec?.scriptProbe;
  if (row.kind === 'event' && scriptProbe !== undefined) {
    const payload = parseScriptProbePayload(row.lastWebhookPayload);
    return {
      prompt: formatScriptProbeWakePrompt(basePrompt, scriptProbe, payload, triggerKind),
      prBatch: null,
    };
  }
  if (row.kind !== 'webhook') return { prompt: basePrompt, prBatch: null };
  if (
    triggerKind === 'webhook' &&
    row.lastWebhookPayload !== null &&
    row.lastWebhookPayload !== ''
  ) {
    return {
      prompt: formatCrossBoundaryIngress({
        kind: 'webhook_payload',
        basePrompt,
        payload: row.lastWebhookPayload,
      }),
      prBatch: null,
    };
  }
  if (triggerKind === 'timeout') {
    return {
      prompt: `${basePrompt}\n\nWatch URL timed out without receiving a callback.`,
      prBatch: null,
    };
  }
  return { prompt: basePrompt, prBatch: null };
}

function finalizePrSubscriptionAfterFire(
  deps: SchedulerDeps,
  row: DueScheduleRow,
  prBatch: PrSubscriptionBatch | null,
): void {
  const prSub = row.triggerSpec?.prSubscription;
  if (prSub === undefined) return;
  const nextWakeCount = prSub.wakeCount + 1;
  const limitReached = nextWakeCount >= prSub.maxWakes;
  const shouldDisable = prBatch?.terminal === true || limitReached;
  deps.db
    .update(schedule)
    .set({
      triggerSpec: {
        ...row.triggerSpec,
        prSubscription: { ...prSub, wakeCount: nextWakeCount },
      },
      ...(shouldDisable ? { enabled: false, nextRunAt: null } : {}),
    })
    .where(eq(schedule.id, row.id))
    .run();
  if (shouldDisable && row.todoId !== null) {
    const updated = getTodo(deps, row.todoId);
    if (updated !== null) deps.hub.publishTodoDoc(updated.teamId, updated);
  }
  if (limitReached && prBatch?.terminal !== true) {
    const label = prSub.repo ? `${prSub.repo}#${prSub.prNumber}` : `PR #${prSub.prNumber}`;
    notifyScheduleTarget(
      deps,
      row,
      formatScheduleFailureNotice(
        `PR subscription for ${label} reached its wake limit (${nextWakeCount}/${prSub.maxWakes}) and stopped. Confirm in the thread to continue.`,
        true,
      ),
    );
  }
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
      lastWebhookPayload: null,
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
        lastWebhookPayload: null,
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

export function createScheduleRunner(deps: SchedulerDeps): {
  runSchedule: (row: DueScheduleRow, now: number) => Promise<void>;
} {
  const firing = new Set<string>();

  function targetIsBusy(row: DueScheduleRow): boolean {
    return isScheduleTargetRunning(deps.db, row);
  }

  async function fireSchedule(row: DueScheduleRow, now: number): Promise<void> {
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
        .set({
          lastRunStatus: 'skipped_running',
          lastRunError: 'target is still running',
          lastWebhookPayload: null,
        })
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
    if (!row.skipIfRunning && row.chiefThreadId !== null && targetIsBusy(row)) {
      updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, now);
      return;
    }
    if (
      row.chiefThreadId !== null &&
      liveCoordinatorInputs(deps.db, chiefAutomationThreadId(row.id)).length > 0
    ) {
      updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, now);
      return;
    }
    const wsDir =
      (deps as { workspacesDir?: string; workspacesDirOf?: () => string }).workspacesDir ??
      (deps as { workspacesDirOf?: () => string }).workspacesDirOf?.();
    const dataDirValue = (deps as { dataDir?: unknown }).dataDir;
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
      ...(typeof dataDirValue === 'string' ? { dataDir: dataDirValue } : {}),
      ...(deps.reposDir !== undefined ? { reposDir: deps.reposDir } : {}),
      ...(wsDir !== undefined ? { workspacesDir: wsDir } : {}),
      ...(deps.machineHub !== undefined ? { machineHub: deps.machineHub } : {}),
      now,
    });
    clearManualTriggerKey(deps, row.id, row.lastTriggerKey);
    if (admission.decision === 'skip') {
      if (row.lastWebhookPayload !== null) {
        deps.db
          .update(schedule)
          .set({ lastWebhookPayload: null })
          .where(eq(schedule.id, row.id))
          .run();
      }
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
    const resolvedModel = resolveAutomationModelChoice(deps.db, row.teamId, row.modelChoice);
    if (row.chiefThreadId !== null) {
      const formattedChief = formatScheduleWakePrompt(row, triggerKind, row.prompt);
      const chiefTurnPrompt = injectCoordinatorWakeSnapshot(
        formattedChief.prompt,
        admission.wakeSnapshot,
      );
      const outcome = scheduleChiefThreadTurn(deps, {
        scheduleId: row.id,
        teamId: row.teamId,
        threadId: row.chiefThreadId,
        prompt: formattedChief.prompt,
        turnPrompt: chiefTurnPrompt,
        createdBy: row.createdBy,
        now,
        expectedNextRunAt: row.nextRunAt,
        nextRunAt: isRecurring(row.kind) ? nextRunAt : null,
        recurring:
          isRecurring(row.kind) ||
          row.triggerSpec?.prSubscription !== undefined ||
          formattedChief.keepEnabled === true ||
          (triggerKind === 'manual' && (row.kind === 'event' || row.kind === 'webhook')),
        triggerKind,
      });
      if (outcome === 'fired') {
        if (formattedChief.keepEnabled === true && row.lastWebhookPayload !== null) {
          deps.db
            .update(schedule)
            .set({ lastWebhookPayload: null })
            .where(eq(schedule.id, row.id))
            .run();
        }
        finalizePrSubscriptionAfterFire(deps, row, formattedChief.prBatch);
        if (
          row.triggerSpec?.scriptProbe !== undefined &&
          shouldDisableScheduleAfterFire(row, { triggerKind })
        ) {
          stopScriptWatchOnMachine(deps.machineHub, row);
        }
        const stepped = deps.db.select().from(schedule).where(eq(schedule.id, row.id)).get();
        markAutomationRunStarted(deps.db, admission.run.id, stepped?.lastRunStepId ?? null, now);
        if (resolvedModel.fallbackNotice !== null) {
          notifyScheduleTarget(deps, row, null, resolvedModel.fallbackNotice);
        }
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
      const deferForGate = isTriggerKind(row.kind)
        ? todoRow.phase === 'needs_input' &&
          todoRow.latestBuildId !== null &&
          hasPendingTaskCard(deps.db, todoRow.latestBuildId)
        : SCHEDULE_GATE_PHASES.has(todoRow.phase) && !restsOnResult(todoRow);
      if (deferForGate) {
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
      if (!isTriggerKind(row.kind)) {
        try {
          assertWorkerScheduleInterval(row, now, false);
        } catch (err) {
          pauseSchedule(deps, row.id, err instanceof Error ? err.message : String(err));
          return;
        }
      }
      if (
        row.triggerSpec?.prSubscription === undefined &&
        row.triggerSpec?.scriptProbe === undefined &&
        history.lastRunAt !== null &&
        now - history.lastRunAt < WORKER_SCHEDULE_MIN_INTERVAL_MS
      ) {
        updateNextRunAtIfUnmoved(
          deps,
          row.id,
          row.nextRunAt,
          history.lastRunAt + WORKER_SCHEDULE_MIN_INTERVAL_MS,
        );
        return;
      }
    }
    const basePrompt = workerCreated
      ? `Scheduled follow-up you set earlier:\n\n${row.prompt}`
      : row.prompt || 'Continue this task.';
    const formattedWake = formatScheduleWakePrompt(row, triggerKind, basePrompt);
    const prompt = formattedWake.prompt;
    let buildId = todoRow.latestBuildId;
    const freshAtConfirm = !workerCreated && todoRow.phase === 'needs_input';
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
      (INPUT_ACCEPTING_OAR_WORKER_STATUSES as readonly string[]).includes(worker.status) &&
      (row.machineId === null || worker.machineId === row.machineId) &&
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
          origin: { kind: 'automation', source: 'schedule' },
        }),
      );
      if (!sent) throw new HttpError(409, 'Runner is offline.');
      recordDispatchedScheduleRun(deps.db, row.id, row.nextRunAt, {
        lastRunAt: now,
        lastRunStepId: worker.id,
        nextRunAt: wake.next,
      });
      markAutomationRunStarted(deps.db, admission.run.id, worker.id, now);
    } else if (
      workerCreated &&
      worker !== undefined &&
      !freshAtConfirm &&
      oar !== undefined &&
      (row.machineId === null || worker.machineId === row.machineId)
    ) {
      await sendBuildSteer(
        deps,
        worker.id,
        { content: prompt, clientMessageId: `schedule-${row.id}-${now}` },
        { afterTurn: true, human: false, origin: 'synthetic' },
      );
      recordDispatchedScheduleRun(deps.db, row.id, row.nextRunAt, {
        lastRunAt: now,
        lastRunStepId: worker.id,
        nextRunAt: wake.next,
      });
      markAutomationRunStarted(deps.db, admission.run.id, worker.id, now);
    } else if (oar !== undefined) {
      const targetMachineId =
        row.machineId ?? todoRow.routeOverride?.machineId ?? worker?.machineId ?? undefined;
      const dispatched = await dispatchOarWorker(oar, {
        prompt,
        promptOrigin: { kind: 'automation', source: 'schedule' },
        ...(targetMachineId !== undefined ? { machineId: targetMachineId } : {}),
        clientMessageId: `schedule-${row.id}-${now}`,
        projectId: row.projectId,
        grantAttachmentTexts: [todoRow.spec],
        routeOverrideModel:
          resolvedModel.effectiveModelChoice ?? todoRow.routeOverride?.model ?? null,
      });
      deps.db.transaction(() => {
        writeTodoPhase(deps.db, {
          target: { todoId: todoRow.id },
          phase: 'building',
          phaseAt: now,
          lastRunAt: now,
          latestBuildId: dispatched.workerSessionId,
          nextVersion: todoRow.v + 1,
        });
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
      if (resolvedModel.fallbackNotice !== null) {
        notifyScheduleTarget(deps, row, null, resolvedModel.fallbackNotice);
      }
      buildId = dispatched.workerSessionId;
    } else if (buildId !== null && !freshAtConfirm) {
      await sendBuildSteer(
        deps,
        buildId,
        {
          content: prompt,
          displayContent: buildAutomationTriggerMessageContent({
            scheduleId: row.id,
            name: automationTriggerName(row.prompt),
            rule: automationTriggerRule(row),
            triggerKind,
            prompt,
          }),
        },
        { afterTurn: true, human: false, schedule: wake },
      );
      if (row.lastWebhookPayload !== null) {
        deps.db
          .update(schedule)
          .set({ lastWebhookPayload: null })
          .where(eq(schedule.id, row.id))
          .run();
      }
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
    } else if (row.triggerSpec?.prSubscription !== undefined) {
      finalizePrSubscriptionAfterFire(deps, row, formattedWake.prBatch);
    } else if (!formattedWake.keepEnabled && shouldDisableScheduleAfterFire(row, { triggerKind })) {
      deps.db
        .update(schedule)
        .set({ enabled: false, nextRunAt: null })
        .where(scheduleArmedWhere(row.id, wake.next))
        .run();
      stopScriptWatchOnMachine(deps.machineHub, row);
      if (row.todoId !== null) {
        const updated = getTodo(deps, row.todoId);
        if (updated !== null) deps.hub.publishTodoDoc(updated.teamId, updated);
      }
    }
    notifyScheduleClock(deps.db);
  }

  function runSchedule(row: DueScheduleRow, now: number): Promise<void> {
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
            : deps.db
                .select({ mode: todo.mode, phase: todo.phase, latestBuildId: todo.latestBuildId })
                .from(todo)
                .where(eq(todo.id, row.todoId))
                .get();
        const deferForGate =
          task !== undefined &&
          (isTriggerKind(row.kind)
            ? task.phase === 'needs_input' &&
              task.latestBuildId !== null &&
              hasPendingTaskCard(deps.db, task.latestBuildId)
            : SCHEDULE_GATE_PHASES.has(task.phase) && !restsOnResult(task));
        if (isWorkerSchedule(row.createdBy) && deferForGate) {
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

  return { runSchedule };
}
