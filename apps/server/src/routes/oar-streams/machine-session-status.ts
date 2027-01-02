import {
  isOwnerWaitingSessionStatus,
  MACHINE_API_ROUTES,
  machineOarSessionStatusBodySchema,
  machineOarWorkerControlResultBodySchema,
  type OarWarmRetention,
  SSE_EVENT_TYPES,
  streamCreateSessionResponseSchema,
  streamWriteCheckpointRequestSchema,
  streamWriteCheckpointResponseSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import {
  holdAccountUntilQuotaReset,
  settleAutomaticAccountSwitchOnTurnEnd,
  withOarSessionAccount,
} from '../../accounts/providers/automatic-account-switch.js';
import { todo } from '../../db/schema.js';
import { runReflexionCycle } from '../../integrations/skill-lifecycle.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { publishLinkedTodo } from '../../machines/runner-offline.js';
import {
  hasPendingParkedOarQuestion,
  parkPendingOarQuestionsForSession,
} from '../../runtime/coordinator/coordinator-question-store.js';
import {
  cascadeStopHelpersForParent,
  notifyHelperSlotChange,
  promoteNextQueuedHelper,
} from '../../runtime/oar/hierarchical-workers.js';
import { resumePrerequisiteDeferredTodos } from '../../runtime/oar/memory-deferred-resume.js';
import {
  closeOarWorkerCardsForSession,
  isCoordinatorWatchedWorker,
  OAR_LIFECYCLE_OUTCOMES,
  type OarLifecycleOutcome,
  oarLifecycleTargetOf,
  routeOarLifecycleOutcome,
} from '../../runtime/oar/oar-control-plane-hooks.js';
import { admitOarSessionWrite } from '../../runtime/oar/oar-stream-store.js';
import {
  drainOarSessionFollowups,
  hasPendingQuestionFollowup,
  isDeterministicDispatchError,
  listFollowupsWaitingTheirTurn,
  markOarFollowupsDeliveredForEpoch,
  recordDeterministicDispatchFailure,
  resumeRelayedFollowupsOnTerminalStatus,
} from '../../runtime/oar/oar-worker-dispatch.js';
import {
  oarHandoffDepsOf,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../runtime/oar/oar-worker-dispatch-context.js';
import {
  parkOarWorkerTodoForQuestion,
  settleOarWorkerTodoStopped,
  syncOarWorkerTodoStatus,
  todoPhaseForWorkerSessionStatus,
  workerTurnNeedsOwner,
} from '../../runtime/oar/oar-worker-todo-sync.js';
import { notifyWorkerRoleCompaction } from '../../runtime/oar/worker-compaction.js';
import { repairStrandedWorkerTodos } from '../../runtime/tasks/stranded-todo-repair.js';
import { settleFixedTaskApp } from '../../runtime/tasks/task-apps.js';
import {
  advanceMergeQueueOfSession,
  isPendingShipAlreadyLandedInEpoch,
  settleOarSessionShipIfPending,
} from '../../runtime/tasks/task-ship.js';
import { oarFailureReasonOf, readOarStreamTail } from '../../runtime/tasks/todo-read.js';
import { testWaitingTasksOfProject } from '../../state/projects/main-catch-up.js';
import { settleAutomationRun } from '../../state/schedules/automation-pipeline.js';
import {
  recordScheduledSessionFailure,
  settleScheduledSessionCompletion,
} from '../../state/schedules/schedules.js';
import type { AppContext } from '../../system/context.js';
import { emitOarWorkerSessionSpans } from '../../system/runtime-otel.js';
import { jsonBody } from '../helpers.js';
import {
  providerFailureEvidenceOf,
  recordWorkerFailure,
  recordWorkerProviderFailure,
} from './provider-failure.js';
import {
  latestAssistantStreamText,
  machineSession,
  oarControlPlaneDepsOf,
  oarWorkerTodoSyncDepsOf,
  resolvePendingWorkerControl,
  sessionRow,
} from './shared.js';

function isOarLifecycleOutcome(status: string): status is OarLifecycleOutcome {
  return (OAR_LIFECYCLE_OUTCOMES as readonly string[]).includes(status);
}

function clearSessionPreparing(ctx: AppContext, sessionId: string): boolean {
  const store = oarStreamStoreOf(ctx);
  const existingMeta = store.readSessionMetadata(sessionId);
  if (existingMeta?.preparing == null) return false;
  const { preparing: _cleared, ...restMeta } = existingMeta;
  store.writeSessionMetadata(sessionId, restMeta);
  return true;
}

export function registerMachineOarSessionStatusRoutes(app: Hono, ctx: AppContext): void {
  app.post(MACHINE_API_ROUTES.oarSessionControlResult, async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarWorkerControlResultBodySchema, await jsonBody(c), 'body');
    machineSession(ctx, c, sessionId);
    resolvePendingWorkerControl(body);
    return c.json({ ok: true });
  });

  app.post(MACHINE_API_ROUTES.oarSessionCheckpoint, async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(streamWriteCheckpointRequestSchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    machineSession(ctx, c, sessionId);
    const checkpoint = await oarStreamStoreOf(ctx).writeCheckpoint(body);
    return c.json(streamWriteCheckpointResponseSchema.parse({ checkpoint }));
  });

  app.post(MACHINE_API_ROUTES.oarSessionStatus, async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarSessionStatusBodySchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    const { row } = machineSession(ctx, c, sessionId);
    if (
      row.kind === 'worker' &&
      row.status === 'completed' &&
      body.status === 'completed' &&
      row.runEpoch === body.runEpoch
    ) {
      // The runner takes the refusal below for "already processed". Make that true first: a server
      // that died while processing the first report left the task without its result.
      await repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(ctx), nowMs(), { sessionId });
    }
    admitOarSessionWrite(row, body.runEpoch, {
      allowStopping: true,
      reportedStatus: body.status,
    });
    const recordFailureAndQuotaHold = (updated: typeof row): void => {
      if (
        row.status === updated.status ||
        (updated.status !== 'failed' && updated.status !== 'rate_limited')
      ) {
        return;
      }
      recordWorkerProviderFailure(ctx, updated);
      if (updated.status === 'rate_limited') {
        const store = oarStreamStoreOf(ctx);
        holdAccountUntilQuotaReset(ctx, {
          row: updated,
          store,
          payload: store.readLatestErrorPayload(updated.id),
        });
      }
    };
    if (row.kind === 'helper') {
      const helper = await oarStreamStoreOf(ctx).updateSessionStatus({
        sessionId,
        status: body.status,
        ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
      });
      recordFailureAndQuotaHold(helper);
      if (
        helper.machineId !== null &&
        [
          'warm_idle',
          'needs_attention',
          'completed',
          'failed',
          'interrupted',
          'disposed',
          'rate_limited',
          'parked_offline',
        ].includes(helper.status)
      ) {
        const promoted = promoteNextQueuedHelper(ctx.db, {
          teamId: helper.teamId,
          machineId: helper.machineId,
          ...(ctx.maxRunningHelpers !== undefined
            ? { maxRunningHelpers: ctx.maxRunningHelpers }
            : {}),
        });
        if (
          promoted.promotedHelperIds.length > 0 ||
          promoted.cancelledHelperIds.length > 0 ||
          row.queuedAt !== null
        ) {
          notifyHelperSlotChange(ctx.db, helper.machineId);
        }
      }
      ctx.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
      return c.json(streamCreateSessionResponseSchema.parse({ session: helper }));
    }
    const streamStore = oarStreamStoreOf(ctx);
    if (row.kind === 'worker' && body.status === 'opening' && row.status !== 'opening') {
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: withOarSessionAccount(streamStore, row),
        }),
      );
    }
    const existingMeta = streamStore.readSessionMetadata(sessionId);
    const preparingUnchanged =
      body.preparing !== undefined &&
      existingMeta?.preparing?.step === body.preparing.step &&
      existingMeta?.preparing?.since === body.preparing.since;
    const clearsPreparing =
      row.kind === 'worker' &&
      (row.status === 'stopping' ||
        [
          'completed',
          'failed',
          'disposed',
          'interrupted',
          'rate_limited',
          'parked_offline',
        ].includes(body.status));
    if (
      body.workspace !== undefined ||
      (body.preparing !== undefined && !clearsPreparing && !preparingUnchanged)
    ) {
      const baseMeta =
        clearsPreparing && existingMeta?.preparing != null
          ? (() => {
              const { preparing: _cleared, ...rest } = existingMeta;
              return rest;
            })()
          : (existingMeta ?? {});
      streamStore.writeSessionMetadata(sessionId, {
        ...baseMeta,
        ...(body.workspace !== undefined ? { workspaceFileInstance: body.workspace } : {}),
        ...(body.preparing !== undefined && !clearsPreparing ? { preparing: body.preparing } : {}),
      });
    } else if (clearsPreparing) {
      clearSessionPreparing(ctx, sessionId);
    }
    if (row.kind === 'worker' && row.status === 'stopping') {
      if (!['disposed', 'failed', 'completed'].includes(body.status)) {
        return c.json(streamCreateSessionResponseSchema.parse({ session: row }));
      }
      const stopped = await oarStreamStoreOf(ctx).updateSessionStatus({
        sessionId,
        status: 'disposed',
        ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
      });
      closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), stopped.id);
      if (stopped.kind === 'worker') {
        settleOarWorkerTodoStopped(
          {
            db: ctx.db,
            hub: ctx.hub,
            user: ctx.user,
            machineHub: ctx.machineHub,
            store: oarStreamStoreOf(ctx),
            ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
          },
          { ...stopped, kind: stopped.kind },
        );
      }
      try {
        await resumeRelayedFollowupsOnTerminalStatus(oarWorkerDispatchOf(ctx), {
          sessionId: stopped.id,
          runEpoch: body.runEpoch,
          status: stopped.status,
        });
        await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), stopped.id);
      } catch (error) {
        ctx.logger?.warn(
          { err: error, sessionId, status: stopped.status },
          'OAR follow-up drain after stop failed',
        );
      }
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: withOarSessionAccount(oarStreamStoreOf(ctx), stopped),
        }),
      );
    }
    const alreadyShippedOnFailure =
      row.kind === 'worker' &&
      (body.status === 'failed' || body.status === 'rate_limited') &&
      isPendingShipAlreadyLandedInEpoch({
        db: ctx.db,
        store: oarStreamStoreOf(ctx),
        sessionId,
        runEpoch: body.runEpoch,
      });
    const autoSwitched = alreadyShippedOnFailure
      ? null
      : await settleAutomaticAccountSwitchOnTurnEnd(ctx, {
          row,
          runEpoch: body.runEpoch,
          reportedStatus: body.status,
          ...(body.runtimeSessionId !== undefined
            ? { runtimeSessionId: body.runtimeSessionId }
            : {}),
          store: oarStreamStoreOf(ctx),
          dispatchDeps: oarWorkerDispatchOf(ctx),
          quotaDeps: oarControlPlaneDepsOf(ctx),
          recordFailure: (targetRow, payload) => {
            const evidence = providerFailureEvidenceOf(payload);
            recordWorkerFailure(
              ctx,
              targetRow,
              evidence.failure === 'auth' ? evidence : { ...evidence, failure: 'quota' },
            );
          },
        });
    if (autoSwitched !== null) {
      if (autoSwitched.kind === 'parked_rate_limited' && autoSwitched.session.kind === 'worker') {
        clearSessionPreparing(ctx, autoSwitched.session.id);
        closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), autoSwitched.session.id);
        try {
          await syncOarWorkerTodoStatus(
            {
              db: ctx.db,
              hub: ctx.hub,
              user: ctx.user,
              machineHub: ctx.machineHub,
              ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
              store: oarStreamStoreOf(ctx),
              homeDir: ctx.homeDir,
              dataDir: ctx.dataDir,
              attachmentsDir: ctx.attachmentsDir,
            },
            { ...autoSwitched.session, kind: 'worker' },
            'rate_limited',
            { fromStatus: row.status },
          );
        } catch (error) {
          ctx.logger?.warn(
            {
              component: 'oar-control-plane',
              event: 'worker_todo_sync_failed',
              err: error,
              sessionId,
            },
            'OAR worker todo sync failed after parked_rate_limited',
          );
        }
      }
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: withOarSessionAccount(oarStreamStoreOf(ctx), autoSwitched.session),
        }),
      );
    }
    if (alreadyShippedOnFailure) {
      const store = oarStreamStoreOf(ctx);
      holdAccountUntilQuotaReset(ctx, {
        row,
        store,
        payload: store.readLatestErrorPayload(row.id),
      });
    }
    const effectiveStatus = alreadyShippedOnFailure ? 'completed' : body.status;
    const updated = await oarStreamStoreOf(ctx).updateSessionStatus({
      sessionId,
      status: effectiveStatus,
      ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
    });
    if (
      updated.kind === 'worker' &&
      ['completed', 'failed', 'disposed', 'interrupted', 'rate_limited', 'parked_offline'].includes(
        updated.status,
      )
    ) {
      clearSessionPreparing(ctx, updated.id);
    } else if (updated.kind === 'worker' && body.preparing !== undefined && !preparingUnchanged) {
      publishLinkedTodo(oarWorkerTodoSyncDepsOf(ctx), sessionId);
    }
    if (
      updated.kind === 'worker' &&
      ['failed', 'disposed', 'interrupted'].includes(updated.status) &&
      cascadeStopHelpersForParent(ctx.db, updated.id).stoppedHelperIds.length > 0
    ) {
      if (updated.machineId !== null) {
        promoteNextQueuedHelper(ctx.db, {
          teamId: updated.teamId,
          machineId: updated.machineId,
          ...(ctx.maxRunningHelpers !== undefined
            ? { maxRunningHelpers: ctx.maxRunningHelpers }
            : {}),
        });
        notifyHelperSlotChange(ctx.db, updated.machineId);
      }
      ctx.hub.publish(updated.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
    }

    if (updated.kind === 'worker') {
      recordFailureAndQuotaHold(updated);
    }
    if (
      updated.kind === 'worker' &&
      row.status !== updated.status &&
      (updated.status === 'completed' ||
        updated.status === 'failed' ||
        updated.status === 'disposed' ||
        updated.status === 'rate_limited' ||
        updated.status === 'interrupted')
    ) {
      settleFixedTaskApp(ctx, updated.id, updated.status === 'completed' ? 'completed' : 'ended');
      const ownerWaiting = isOwnerWaitingSessionStatus(row.status);
      if (ownerWaiting) {
        parkPendingOarQuestionsForSession(oarControlPlaneDepsOf(ctx), updated.id);
      } else {
        const warmIdleEnded =
          row.status === 'warm_idle' &&
          (updated.status === 'disposed' ||
            updated.status === 'interrupted' ||
            updated.status === 'failed');
        closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), updated.id, {
          includeParked: updated.status !== 'completed' && !warmIdleEnded,
        });
      }
      const settledShip = settleOarSessionShipIfPending({
        db: ctx.db,
        store: oarStreamStoreOf(ctx),
        hub: ctx.hub,
        sessionId: updated.id,
        runEpoch: body.runEpoch,
        terminalStatus:
          updated.status === 'rate_limited'
            ? 'failed'
            : updated.status === 'interrupted'
              ? 'disposed'
              : updated.status,
      });
      if (settledShip !== null) advanceMergeQueueOfSession(oarWorkerDispatchOf(ctx), updated.id);
      if (settledShip?.state === 'shipped' && updated.projectId !== null) {
        testWaitingTasksOfProject(oarWorkerDispatchOf(ctx), updated.projectId);
      }
      try {
        const streamStore = oarStreamStoreOf(ctx);
        const meta = streamStore.readSessionMetadata(updated.id);
        const records = streamStore.readAll(updated.id);
        emitOarWorkerSessionSpans({
          sessionId: updated.id,
          teamId: updated.teamId,
          projectId: updated.projectId,
          parentChiefThreadId: updated.parentChiefThreadId,
          runtime: updated.runtime,
          status: updated.status,
          model: meta?.model ?? null,
          prompt: meta?.prompt ?? null,
          createdAt: updated.createdAt,
          endedAt: updated.updatedAt,
          records,
        });
      } catch (err) {
        ctx.logger?.warn(
          { err, sessionId: updated.id },
          'failed to capture completed session archive',
        );
      }
    }
    const parkedForQuestion =
      updated.kind === 'worker' &&
      (updated.status === 'completed' ||
        (row.status === 'waiting_question' &&
          (updated.status === 'disposed' ||
            updated.status === 'interrupted' ||
            updated.status === 'failed')) ||
        (row.status === 'warm_idle' &&
          (updated.status === 'disposed' ||
            updated.status === 'interrupted' ||
            updated.status === 'failed'))) &&
      (hasPendingParkedOarQuestion(ctx.db, updated.id) ||
        hasPendingQuestionFollowup(ctx.db, updated.id));
    let automationQuiet = false;
    let scheduledFailureRecorded = false;
    const watchedByCoordinator =
      updated.kind === 'worker' &&
      isCoordinatorWatchedWorker(ctx.db, {
        sessionId: updated.id,
        teamId: updated.teamId,
        parentChiefThreadId: updated.parentChiefThreadId,
      });
    const answersNextMessage =
      !parkedForQuestion &&
      updated.kind === 'worker' &&
      updated.status === 'completed' &&
      listFollowupsWaitingTheirTurn(ctx.db, updated.id).length > 0;
    if (
      !parkedForQuestion &&
      !answersNextMessage &&
      updated.kind === 'worker' &&
      row.status !== updated.status &&
      (updated.status === 'completed' || updated.status === 'failed')
    ) {
      const workerFailureText =
        updated.status === 'failed'
          ? (oarFailureReasonOf(readOarStreamTail({ homeDir: ctx.homeDir }, sessionId)) ??
            'OAR worker session failed')
          : null;
      const settlement = settleAutomationRun(ctx.db, {
        sessionId,
        text: latestAssistantStreamText(oarStreamStoreOf(ctx), sessionId),
        isDirectUserTurn: false,
        ...(workerFailureText !== null ? { error: workerFailureText } : {}),
      });
      automationQuiet = settlement.suppress;
      if (updated.status === 'failed') {
        if (workerFailureText !== null && isDeterministicDispatchError(workerFailureText)) {
          const meta = oarStreamStoreOf(ctx).readSessionMetadata(updated.id);
          if (meta?.prompt) {
            recordDeterministicDispatchFailure({
              db: ctx.db,
              teamId: updated.teamId,
              sessionId: updated.id,
              parentChiefThreadId: updated.parentChiefThreadId,
              projectId: updated.projectId,
              runtime: updated.runtime,
              ...(meta.model !== undefined ? { model: meta.model } : {}),
              prompt: meta.prompt,
              error: workerFailureText,
            });
          }
        }
        scheduledFailureRecorded = recordScheduledSessionFailure(
          {
            db: ctx.db,
            hub: ctx.hub,
            user: ctx.user,
            ...(ctx.vapidKeys !== undefined ? { vapidKeys: ctx.vapidKeys } : {}),
          },
          sessionId,
          workerFailureText ?? 'OAR worker session failed',
        );
        if (workerFailureText !== null && workerFailureText.trim() !== '') {
          void runReflexionCycle({
            db: ctx.db,
            skillsDir: ctx.skillsDir,
            taskId: updated.id,
            failureTrace: workerFailureText,
          }).catch((error: unknown) => {
            ctx.logger?.warn({ err: error, sessionId }, 'reflexion distillation on failure failed');
          });
        }
      } else if (settlement.run === null) {
        settleScheduledSessionCompletion(ctx.db, sessionId);
      }
    }
    const suppressWatchedTerminalNotification =
      updated.kind === 'worker' &&
      watchedByCoordinator &&
      (updated.status === 'completed' || updated.status === 'failed');
    let lifecycleNeedsOwnerNotified = false;
    if (
      !parkedForQuestion &&
      !answersNextMessage &&
      !automationQuiet &&
      !scheduledFailureRecorded &&
      !suppressWatchedTerminalNotification &&
      row.status !== updated.status &&
      isOarLifecycleOutcome(updated.status)
    ) {
      const lifecycleOutcome: OarLifecycleOutcome =
        updated.kind === 'worker' &&
        updated.status === 'completed' &&
        workerTurnNeedsOwner(oarStreamStoreOf(ctx).readAll(updated.id), body.runEpoch)
          ? 'waiting_question'
          : updated.status;
      try {
        routeOarLifecycleOutcome(
          oarControlPlaneDepsOf(ctx),
          oarLifecycleTargetOf(ctx.db, {
            sessionId: updated.id,
            teamId: updated.teamId,
            kind: updated.kind,
          }),
          lifecycleOutcome,
        );
        if (lifecycleOutcome === 'waiting_question') {
          lifecycleNeedsOwnerNotified = true;
        }
      } catch (error) {
        ctx.logger?.warn(
          {
            component: 'oar-control-plane',
            event: 'lifecycle_route_failed',
            err: error,
            sessionId,
            status: updated.status,
          },
          'OAR lifecycle route failed after status committed',
        );
      }
    }
    if (parkedForQuestion) {
      try {
        parkOarWorkerTodoForQuestion(
          {
            db: ctx.db,
            hub: ctx.hub,
            user: ctx.user,
            machineHub: ctx.machineHub,
            store: oarStreamStoreOf(ctx),
            ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
          },
          updated,
        );
      } catch (error) {
        ctx.logger?.warn(
          {
            component: 'oar-control-plane',
            event: 'worker_todo_park_failed',
            err: error,
            sessionId,
          },
          'OAR worker todo park for question failed after status committed',
        );
      }
    } else if (
      !answersNextMessage &&
      updated.kind === 'worker' &&
      (row.status !== updated.status || updated.status === 'active') &&
      todoPhaseForWorkerSessionStatus(updated.status) !== null
    ) {
      try {
        await syncOarWorkerTodoStatus(
          oarWorkerTodoSyncDepsOf(ctx),
          { ...updated, kind: 'worker' },
          updated.status as Parameters<typeof syncOarWorkerTodoStatus>[2],
          {
            fromStatus: row.status,
            ...(lifecycleNeedsOwnerNotified ? { skipOwnerNotify: true } : {}),
          },
        );
      } catch (error) {
        ctx.logger?.warn(
          {
            component: 'oar-control-plane',
            event: 'worker_todo_sync_failed',
            err: error,
            sessionId,
            status: updated.status,
          },
          'OAR worker todo sync failed after status committed',
        );
      }
      if (updated.status === 'completed') {
        try {
          const completedTodo = ctx.db
            .select({ id: todo.id, phase: todo.phase })
            .from(todo)
            .where(eq(todo.latestBuildId, updated.id))
            .get();
          if (
            completedTodo !== undefined &&
            (completedTodo.phase === 'done' || completedTodo.phase === 'waiting_merge')
          ) {
            await resumePrerequisiteDeferredTodos(ctx, updated.teamId, completedTodo.id);
          }
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId, status: updated.status },
            'prerequisite deferred todo auto-start failed after completion',
          );
        }
      }
    }
    if (updated.kind === 'worker') {
      if (
        ['active', 'warm_idle', 'waiting_approval', 'waiting_question', 'needs_attention'].includes(
          updated.status,
        )
      ) {
        try {
          markOarFollowupsDeliveredForEpoch(ctx.db, updated.id, body.runEpoch);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId, status: updated.status },
            'OAR follow-up delivery mark failed',
          );
        }
      }
      if (
        [
          'completed',
          'failed',
          'disposed',
          'aborted',
          'rate_limited',
          'parked_offline',
          'interrupted',
        ].includes(updated.status)
      ) {
        try {
          await resumeRelayedFollowupsOnTerminalStatus(oarWorkerDispatchOf(ctx), {
            sessionId: updated.id,
            runEpoch: body.runEpoch,
            status: updated.status,
          });
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId, status: updated.status },
            'OAR follow-up terminal recovery failed',
          );
        }
      }
      try {
        await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), updated.id);
      } catch (error) {
        ctx.logger?.warn(
          { err: error, sessionId, status: updated.status },
          'OAR follow-up drain failed',
        );
      }
    }
    if (updated.kind === 'worker' && ctx.user !== undefined && ctx.hub !== undefined) {
      try {
        notifyWorkerRoleCompaction(ctx, oarHandoffDepsOf(ctx), {
          sessionId: updated.id,
          status: updated.status,
          runEpoch: updated.runEpoch,
        });
      } catch (error) {
        ctx.logger?.warn(
          { event: 'worker_compaction_schedule_failed', sessionId, err: error },
          'worker role compaction scheduling failed',
        );
      }
    }
    const finalSession = sessionRow(ctx, sessionId) ?? updated;
    const warmRetention = resolveWorkerWarmRetention(ctx, finalSession);
    return c.json(
      streamCreateSessionResponseSchema.parse({
        session: withOarSessionAccount(oarStreamStoreOf(ctx), finalSession),
        ...(warmRetention !== undefined ? { warmRetention } : {}),
      }),
    );
  });
}

const PRESERVED_TODO_PHASES: readonly string[] = [
  'needs_input',
  'waiting_merge',
  'building',
  'confirm',
  'queued',
];

function resolveWorkerWarmRetention(
  ctx: Parameters<typeof oarStreamStoreOf>[0],
  sessionRowValue: { readonly id: string; readonly kind: string; readonly status: string },
): OarWarmRetention | undefined {
  if (sessionRowValue.kind !== 'worker') return undefined;
  if (
    sessionRowValue.status === 'waiting_question' ||
    hasPendingParkedOarQuestion(ctx.db, sessionRowValue.id) ||
    hasPendingQuestionFollowup(ctx.db, sessionRowValue.id)
  ) {
    return 'preserve';
  }
  const linked = ctx.db
    .select({ phase: todo.phase, archivedAt: todo.archivedAt })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionRowValue.id))
    .get();
  if (
    linked !== undefined &&
    linked.archivedAt === null &&
    PRESERVED_TODO_PHASES.includes(linked.phase)
  ) {
    return 'preserve';
  }
  return 'reclaim_promptly';
}
