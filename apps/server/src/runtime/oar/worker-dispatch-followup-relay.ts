import {
  AGENT_TURN_END_REASON,
  classifyRetryFailureWithCode,
  type InputOrigin,
  isAcpHistoryOnlySessionError,
  type MachineOarWorkerEvent,
  machineOarWorkerDisposeEventSchema,
  machineOarWorkerInputEventSchema,
  type OarWorkerInputRequest,
  RETRY_PARKED_MARK,
  RETRY_STREAK_LIMIT,
  type StreamRecord,
  shipClientMessageId,
  type TodoRecord,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type FollowupState, machine, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { assertProjectWritable } from '../../state/projects/project-writable.js';
import {
  ASK_CLOSED_BY_MESSAGE_REASON,
  closeTaskCardsForSession,
} from '../coordinator/coordinator-question-store.js';
import { restoreChiefWatchForWorkerSession } from '../coordinator/watch-store.js';
import { collectHandoffFacts, deterministicHandoffBrief } from './oar-handoff-facts.js';
import type { OarStreamStore } from './oar-stream-store.js';
import type {
  OarWorkerDispatchDeps,
  OarWorkerSessionHub as SessionHub,
} from './oar-worker-dispatch-deps.js';
import { writeSessionStatus } from './session-writers.js';
import { isSupersededWorkerSession } from './superseded-session.js';
import {
  isBoundAccountReusableOnRunner,
  shouldResetWarmIdleForBoundAccount,
} from './worker-account-recheck.js';

import {
  buildOarWorkerEventPlan,
  grantWorkerAttachments,
  runnerRef,
  sessionWorkspaceOnRunner,
} from './worker-dispatch-event-plan.js';
import {
  appendFollowupUserRecord,
  appendServerOarRecords,
  clearPendingOarWorkerInput,
  disposeWarmIdleForShip,
  epochHasExecutionEvidence,
  epochHasRecords,
  type FollowupDrainOptions,
  type FollowupRow,
  getFollowup,
  insertFollowup,
  isLiveOarInputStatus,
  isQuestionOutcomeClientMessageId,
  isSettledOarFollowupStatus,
  isStoppingOarStatus,
  listPendingFollowupsForSession,
  listQueuedFollowupsForMachine,
  listUnconfirmedOarWorkerInputsForMachine,
  markFollowupDelivered,
  pendingShipForFollowup,
  queueFollowupOffline,
  recordOwnerInput,
  releaseQueuedFollowup,
  resolveFollowupInputOrigin,
  shipFollowupOwningEpoch,
  shipSpecForClientMessage,
  trackPendingOarWorkerInput,
  turnIsOver,
  updateFollowup,
} from './worker-dispatch-followup-store.js';
import { pickedWorkerModel, workerRunModel } from './worker-dispatch-routing.js';
import {
  type FullMachineRow,
  runnerDispatchAccountEligibility,
  runtimeUnsupportedReason,
  type SessionRow,
  sessionRow,
  tryWorkerDispatchRunner,
  workerAccountOnRunner,
} from './worker-dispatch-runner-selection.js';

const SETTLED_OAR_INPUT_STATUSES: readonly string[] = [
  'completed',
  'failed',
  'disposed',
  'parked_offline',
  'rate_limited',
  'stopping',
];

export async function resendUnconfirmedOarWorkerInputsForMachine(
  deps: OarWorkerDispatchDeps,
  machineId: string,
  options?: { immediate?: boolean },
): Promise<void> {
  const now = nowMs();
  const minAgeMs = options?.immediate === true ? 0 : undefined;
  for (const item of listUnconfirmedOarWorkerInputsForMachine(
    machineId,
    now,
    minAgeMs !== undefined ? { minAgeMs } : undefined,
  )) {
    const row = sessionRow(deps.db, item.sessionId);
    if (!row || row.teamId !== item.teamId || row.machineId !== machineId) {
      clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
      continue;
    }
    if (row.runEpoch !== item.runEpoch) {
      clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
      continue;
    }
    if (SETTLED_OAR_INPUT_STATUSES.includes(row.status)) {
      clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
      continue;
    }
    const pendingFollowups = listPendingFollowupsForSession(deps.db, item.sessionId);
    const followupIndex = pendingFollowups.findIndex(
      (candidate) => candidate.clientMessageId === item.clientMessageId,
    );
    if (followupIndex >= 0) {
      const followup = pendingFollowups[followupIndex];
      if (
        followup === undefined ||
        followup.state !== 'relayed' ||
        followup.targetEpoch !== item.runEpoch ||
        followup.userRecordEmitted === 1
      ) {
        clearPendingOarWorkerInput(item.sessionId, item.runEpoch, item.clientMessageId);
        continue;
      }
      if (
        pendingFollowups
          .slice(0, followupIndex)
          .some((candidate) => candidate.state === 'queued_offline')
      ) {
        continue;
      }
    }

    try {
      trackPendingOarWorkerInput({ ...item, sentAt: nowMs() });
      relayOarWorkerInputSync(deps, row, item.text, item.clientMessageId, {
        ...(item.origin !== undefined ? { origin: item.origin } : {}),
        ...(item.interrupt !== undefined ? { interrupt: item.interrupt } : {}),
      });
    } catch (err) {
      deps.logger?.warn(
        { err, sessionId: row.id, clientMessageId: item.clientMessageId },
        'failed to relay queued worker input after reconnect',
      );
    }
  }
}

export function deliverParkedQuestionOutcome(
  deps: OarWorkerDispatchDeps,
  input: {
    sessionId: string;
    prompt: string;
    clientMessageId: string;
    grantAttachmentTexts?: readonly string[];
  },
): Promise<{ ok: true; queued?: boolean }> {
  return relayOarWorkerInput(
    deps,
    input.sessionId,
    { text: input.prompt, clientMessageId: input.clientMessageId },
    {
      origin: 'user',
      ...(input.grantAttachmentTexts !== undefined
        ? { grantAttachmentTexts: input.grantAttachmentTexts }
        : {}),
    },
  );
}

export function reopenTodoForFollowup(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'hub' | 'readTodo' | 'logger'>,
  sessionId: string,
): TodoRecord | null {
  const linked = deps.db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  if (
    !linked ||
    linked.phase === 'building' ||
    linked.phase === 'closed' ||
    linked.archivedAt !== null
  ) {
    return null;
  }
  if (linked.phase === 'queued') {
    const currentSession = deps.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, sessionId))
      .get();
    if (currentSession?.status === 'opening') return null;
  }
  const ts = nowMs();
  writeTodoPhase(deps.db, {
    target: { todoId: linked.id },
    phase: 'building',
    phaseAt: ts,
    lastRunAt: ts,
    nextVersion: linked.v + 1,
  });
  const updated = deps.readTodo?.(linked.id) ?? null;
  if (updated !== null && deps.hub) {
    try {
      deps.hub.publishTodoDoc(updated.teamId, updated);
    } catch (err) {
      deps.logger?.warn(
        { err, todoId: updated.id },
        'failed to publish updated todo doc after parked question outcome',
      );
    }
  }
  return updated;
}

function followupStartEventPlan(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  input: {
    runEpoch: number;
    followup: FollowupRow;
    targetRunner: { id: string; name: string } & Partial<typeof machine.$inferSelect>;
  },
): { event: MachineOarWorkerEvent; recordMetadata: () => void } {
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const linkedTodo = deps.db
    .select({ projectId: todo.projectId, routeOverride: todo.routeOverride })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const {
    runtime: effectiveRuntime,
    model: effectiveModel,
    effort: effectiveEffort,
  } = workerRunModel(
    deps.db,
    deps.teamId,
    row.runtime,
    pickedWorkerModel(linkedTodo, priorMetadata),
    priorMetadata?.model,
  );
  const runtimeChanged = effectiveRuntime !== row.runtime;
  const runnerChanged = input.targetRunner.id !== row.machineId;
  const priorAccountId =
    typeof priorMetadata?.accountId === 'string' ? priorMetadata.accountId : undefined;
  const priorAccountEligible =
    priorAccountId !== undefined &&
    (input.targetRunner.capabilities === undefined ||
      isBoundAccountReusableOnRunner(
        deps,
        input.targetRunner as FullMachineRow,
        effectiveRuntime,
        effectiveModel,
        priorAccountId,
        nowMs(),
      ).reusable);
  const runnerPickedAccountId =
    input.targetRunner.capabilities !== undefined
      ? workerAccountOnRunner(
          deps,
          input.targetRunner as FullMachineRow,
          effectiveRuntime,
          effectiveModel,
        )
      : undefined;
  const effectiveAccountId = runtimeChanged
    ? runnerPickedAccountId
    : runnerChanged
      ? (runnerPickedAccountId ?? priorAccountId)
      : priorAccountEligible
        ? priorAccountId
        : (runnerPickedAccountId ?? priorAccountId);
  const pendingShip = shipSpecForClientMessage(priorMetadata, input.followup.clientMessageId);
  return buildOarWorkerEventPlan(deps, {
    sessionId: row.id,
    runtime: effectiveRuntime,
    runEpoch: input.runEpoch,
    clientMessageId: input.followup.clientMessageId,
    prompt: input.followup.text,
    promptOrigin: resolveFollowupInputOrigin(deps.db, row.id, input.followup),
    projectId: priorMetadata?.projectId ?? linkedTodo?.projectId ?? null,
    runner: input.targetRunner,
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
    ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    ...(effectiveAccountId !== undefined
      ? { accountId: effectiveAccountId }
      : runtimeChanged
        ? { accountId: null }
        : {}),
    ...(pendingShip !== undefined ? { ship: pendingShip } : {}),
  });
}

function resolveFollowupRunner(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
): typeof machine.$inferSelect | null {
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const linkedTodo = deps.db
    .select({ projectId: todo.projectId, routeOverride: todo.routeOverride })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const projectId = priorMetadata?.projectId ?? linkedTodo?.projectId ?? null;
  const pinnedMachineId = linkedTodo?.routeOverride?.machineId ?? null;
  const {
    choice,
    runtime: effectiveRuntime,
    model: effectiveModel,
  } = workerRunModel(
    deps.db,
    deps.teamId,
    row.runtime,
    pickedWorkerModel(linkedTodo, priorMetadata),
    priorMetadata?.model,
  );
  const runtimeChanged = effectiveRuntime !== row.runtime;
  const isRateLimited = row.status === 'rate_limited';
  const allowRetarget =
    row.machineId === null ||
    runtimeChanged ||
    row.runtimeSessionId === null ||
    choice !== null ||
    (isRateLimited && pinnedMachineId !== row.machineId);
  if (row.machineId !== null && deps.machineHub.isConnected(row.machineId)) {
    const existing = deps.db
      .select()
      .from(machine)
      .where(and(eq(machine.id, row.machineId), eq(machine.teamId, deps.teamId)))
      .get();
    if (existing !== undefined) {
      if (!runtimeChanged && !isRateLimited) return existing;
      if (
        runtimeUnsupportedReason(existing, effectiveRuntime, effectiveModel) === null &&
        runnerDispatchAccountEligibility(deps, existing, {
          runtime: effectiveRuntime,
          model: effectiveModel,
        }).kind === 'eligible'
      ) {
        return existing;
      }
    }
  }
  if (allowRetarget) {
    try {
      const selected = tryWorkerDispatchRunner(deps, undefined, {
        runtime: effectiveRuntime,
        model: effectiveModel,
        requiredCapabilities: linkedTodo?.routeOverride?.requiredCapabilities ?? null,
        placesWorkspace: (runner) =>
          sessionWorkspaceOnRunner(deps, row, projectId, runner.id) !== 'unreachable',
      });
      if (selected.kind === 'selected') return selected.runner;
    } catch {
      return null;
    }
  }
  return null;
}

async function resumeSettledSessionWithFollowup(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  followup: FollowupRow,
  options: { reopenTodo?: boolean } = {},
): Promise<{ ok: true; queued?: boolean }> {
  const fresh = sessionRow(deps.db, row.id);
  if (!fresh || fresh.teamId !== deps.teamId) throw notFound(`OAR session ${row.id}`);
  if (isLiveOarInputStatus(fresh.status)) {
    return relayFollowupToLiveSession(deps, fresh, followup, options);
  }
  if (!isSettledOarFollowupStatus(fresh.status)) {
    return queueFollowupOffline(deps, fresh, followup);
  }
  const targetRunner = resolveFollowupRunner(deps, fresh);
  if (targetRunner === null || !deps.machineHub.isConnected(targetRunner.id)) {
    return queueFollowupOffline(deps, fresh, followup);
  }
  const runner = targetRunner.id;

  if (followup.userRecordEmitted !== 1) {
    await appendFollowupUserRecord(deps, fresh, followup);
    updateFollowup(deps.db, followup.id, { userRecordEmitted: 1 });
  }
  if (fresh.status === 'rate_limited') deps.releaseQuotaWait?.(fresh.id);
  const priorMetaForShip = deps.store.readSessionMetadata(fresh.id);
  const isShipFollowup =
    priorMetaForShip?.pendingShip != null &&
    followup.clientMessageId === shipClientMessageId(priorMetaForShip.pendingShip.shipId);

  const nextEpoch = fresh.runEpoch + 1;
  const plan = followupStartEventPlan(
    deps,
    { ...fresh, runEpoch: nextEpoch, status: 'opening' },
    {
      runEpoch: nextEpoch,
      followup,
      targetRunner,
    },
  );
  const runtimeChanged = plan.event.runtime !== fresh.runtime;
  const runnerChanged = runner !== fresh.machineId;
  const priorAccountId = priorMetaForShip?.accountId;
  const nextAccountId = plan.event.accountId;
  const accountChanged =
    priorAccountId !== nextAccountId &&
    (priorAccountId !== undefined || nextAccountId !== undefined);
  const priorHistoryOnly =
    fresh.status === 'failed' && epochFailure(deps.store, fresh.id, fresh.runEpoch).historyOnly;
  const hasPriorConversationHistory = deps.store.readAll(fresh.id).some((record) => {
    if (record.kind === 'assistant' || record.kind === 'question' || record.kind === 'approval') {
      return true;
    }
    if (record.kind === 'tool') {
      const payload = record.payload;
      return !(
        typeof payload === 'object' &&
        payload !== null &&
        (payload as Record<string, unknown>).type === 'git_receipt'
      );
    }
    if (record.kind !== 'user') return false;
    const payload = record.payload;
    if (typeof payload === 'object' && payload !== null) {
      const msgId = (payload as Record<string, unknown>).clientMessageId;
      if (msgId === followup.clientMessageId) return false;
    }
    return true;
  });
  const needsContinuationHandoff =
    !isShipFollowup &&
    hasPriorConversationHistory &&
    (runtimeChanged ||
      runnerChanged ||
      accountChanged ||
      priorHistoryOnly ||
      fresh.runtimeSessionId === null);
  let dispatchEvent = plan.event;
  if (needsContinuationHandoff) {
    const linkedTodoRow = deps.db.select().from(todo).where(eq(todo.latestBuildId, fresh.id)).get();
    const resumeReason =
      fresh.status === 'rate_limited'
        ? 'rate_limited'
        : accountChanged
          ? 'account_changed'
          : 'followup_resume';
    const facts = await collectHandoffFacts(
      { store: deps.store },
      { sessionId: fresh.id, linkedTodoRow, reason: resumeReason },
    );
    const brief = deterministicHandoffBrief(facts);
    dispatchEvent = {
      ...plan.event,
      prompt: `${brief}\n\nNew follow-up instruction from owner:\n${followup.text}`,
    };
  }
  let claimLost = false;
  deps.db.transaction(
    () => {
      if (isSupersededWorkerSession(deps.db, fresh.id)) {
        claimLost = true;
        return;
      }
      const claimed = writeSessionStatus(deps.db, {
        sessionId: fresh.id,
        status: 'opening',
        expectedRunEpoch: fresh.runEpoch,
        allowedFromStatuses: [fresh.status],
        closedAt: null,
        extra: {
          runtime: plan.event.runtime,
          ...(runtimeChanged || runnerChanged || accountChanged || priorHistoryOnly
            ? { runtimeSessionId: null }
            : {}),
          runEpoch: nextEpoch,
          machineId: runner,
        },
      });
      if (claimed !== 1) {
        claimLost = true;
        return;
      }
      updateFollowup(deps.db, followup.id, {
        state: 'resuming',
        targetEpoch: nextEpoch,
        machineId: runner,
        userRecordEmitted: 1,
      });
    },
    { behavior: 'immediate' },
  );
  if (claimLost) return { ok: true };
  if (!isShipFollowup) {
    if (options.reopenTodo !== false) {
      reopenTodoForFollowup(deps, fresh.id);
    }
    restoreChiefWatchForWorkerSession(deps, { teamId: deps.teamId, sessionId: fresh.id });
  }
  plan.recordMetadata();
  deps.machineHub.sendToMachine(runner, dispatchEvent);
  return { ok: true };
}

async function relayFollowupToLiveSession(
  deps: OarWorkerDispatchDeps,
  row: SessionRow,
  followup: FollowupRow,
  options: { reopenTodo?: boolean; interruptWith?: string | undefined } = {},
): Promise<{ ok: true; queued?: boolean }> {
  const machineId = row.machineId;
  if (machineId === null || !deps.machineHub.isConnected(machineId)) {
    return queueFollowupOffline(deps, row, followup);
  }
  const meta = deps.store.readSessionMetadata(row.id);
  const isShipFollowup =
    meta?.pendingShip != null &&
    followup.clientMessageId === shipClientMessageId(meta.pendingShip.shipId);
  const needsWarmIdleAccountSwitch =
    row.status === 'warm_idle' && meta?.pendingAccountSwitchEpoch === row.runEpoch;
  const needsWarmIdleLiveAccountRecheck =
    row.status === 'warm_idle' &&
    !isShipFollowup &&
    !needsWarmIdleAccountSwitch &&
    meta?.pendingModelSwitchEpoch !== row.runEpoch &&
    shouldResetWarmIdleForBoundAccount(deps, {
      machineId,
      runtime: row.runtime,
      model: meta?.model,
      boundAccountId: meta?.accountId,
    });
  const needsWarmIdleReset =
    row.status === 'warm_idle' &&
    (meta?.pendingModelSwitchEpoch === row.runEpoch ||
      needsWarmIdleAccountSwitch ||
      needsWarmIdleLiveAccountRecheck);
  if (isShipFollowup || needsWarmIdleReset) {
    if (needsWarmIdleAccountSwitch && meta !== null) {
      deps.store.writeSessionMetadata(row.id, {
        ...meta,
        ...(meta.pendingAccountSwitchToId !== undefined
          ? { accountId: meta.pendingAccountSwitchToId }
          : {}),
        pendingAccountSwitchEpoch: undefined,
        pendingAccountSwitchToId: undefined,
      });
    }
    updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
    if (row.status === 'warm_idle') disposeWarmIdleForShip(deps, row);
    return { ok: true, queued: true };
  }
  updateFollowup(deps.db, followup.id, {
    state: 'relayed',
    targetEpoch: row.runEpoch,
    machineId,
  });
  const origin = resolveFollowupInputOrigin(deps.db, row.id, followup);
  const interrupt = options.interruptWith === followup.clientMessageId ? true : undefined;
  const event = machineOarWorkerInputEventSchema.parse({
    type: 'oar.worker.input',
    sessionId: row.id,
    runEpoch: row.runEpoch,
    text: followup.text,
    clientMessageId: followup.clientMessageId,
    origin,
    ...(interrupt === true ? { interrupt: true } : {}),
  });
  if (!deps.machineHub.sendToMachine(machineId, event)) {
    updateFollowup(deps.db, followup.id, { state: 'queued_offline', targetEpoch: null });
    return { ok: true, queued: true };
  }
  trackPendingOarWorkerInput({
    sessionId: row.id,
    teamId: row.teamId,
    machineId,
    runEpoch: row.runEpoch,
    clientMessageId: followup.clientMessageId,
    text: followup.text,
    origin,
    ...(interrupt === true ? { interrupt: true } : {}),
  });
  if (row.status !== 'active' && row.status !== 'opening') {
    const promoted = writeSessionStatus(deps.db, {
      sessionId: row.id,
      status: 'active',
      expectedRunEpoch: row.runEpoch,
      allowedFromStatuses: [row.status],
      closedAt: null,
    });
    if (promoted !== 1) return { ok: true };
  }
  if (options.reopenTodo !== false) {
    reopenTodoForFollowup(deps, row.id);
  }
  restoreChiefWatchForWorkerSession(deps, { teamId: deps.teamId, sessionId: row.id });
  return { ok: true };
}

export async function drainOarSessionFollowups(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  options: FollowupDrainOptions = {},
): Promise<void> {
  const initialRow = sessionRow(deps.db, sessionId);
  if (
    initialRow !== undefined &&
    options.allowTerminalRetry !== true &&
    failedEpochRetryStopped(deps, initialRow)
  ) {
    return;
  }
  for (const followup of listPendingFollowupsForSession(deps.db, sessionId)) {
    const row = sessionRow(deps.db, sessionId);
    if (!row || row.teamId !== deps.teamId) return;
    if (followup.state === 'queued_turn') {
      if (!turnIsOver(row.status)) continue;
      releaseQueuedFollowup(deps, row.teamId, followup);
      await drainOarSessionFollowups(deps, sessionId, options);
      return;
    }
    const machineId = row.machineId;
    if (
      (machineId === null && !isSettledOarFollowupStatus(row.status)) ||
      (machineId !== null &&
        !deps.machineHub.isConnected(machineId) &&
        !(row.status === 'rate_limited' && isSettledOarFollowupStatus(row.status)))
    ) {
      await queueFollowupOffline(deps, row, followup);
      continue;
    }
    if (isStoppingOarStatus(row.status)) {
      updateFollowup(deps.db, followup.id, {
        state: 'queued_offline',
        targetEpoch: null,
      });
      continue;
    }
    if (isSettledOarFollowupStatus(row.status)) {
      const interruptedShip = shipFollowupOwningEpoch(deps, row.id, row.runEpoch);
      await resumeSettledSessionWithFollowup(deps, row, interruptedShip ?? followup, {
        reopenTodo: options.reopenTodo,
      });
      return;
    }
    if (machineId === null) continue;
    if (isLiveOarInputStatus(row.status)) {
      const shipFollowup = pendingShipForFollowup(deps, sessionId, followup.clientMessageId);
      if (
        shipFollowup !== null &&
        !(followup.state === 'resuming' && followup.targetEpoch === row.runEpoch)
      ) {
        updateFollowup(deps.db, followup.id, {
          state: 'queued_offline',
          targetEpoch: null,
        });
        if (row.status === 'warm_idle') disposeWarmIdleForShip(deps, row);
        return;
      }
      if (followup.state === 'resuming' && followup.targetEpoch === row.runEpoch) {
        if (
          options.resendInFlight === true &&
          row.status === 'opening' &&
          !epochHasRecords(deps.store, row.id, row.runEpoch)
        ) {
          const plan = followupStartEventPlan(deps, row, {
            runEpoch: row.runEpoch,
            followup,
            targetRunner: runnerRef(deps.db, machineId),
          });
          plan.recordMetadata();
          deps.machineHub.sendToMachine(machineId, plan.event);
        }
        continue;
      }
      if (followup.state === 'relayed' && followup.targetEpoch === row.runEpoch) {
        continue;
      }
      if (followup.state === 'queued_offline' && followup.targetEpoch === row.runEpoch) {
        if (row.status === 'warm_idle') {
          deps.machineHub.sendToMachine(
            machineId,
            machineOarWorkerDisposeEventSchema.parse({
              type: 'oar.worker.dispose',
              sessionId: row.id,
              runEpoch: row.runEpoch,
            }),
          );
        }
        return;
      }
      if (followup.userRecordEmitted === 1) {
        if (row.status === 'warm_idle') {
          deps.machineHub.sendToMachine(
            machineId,
            machineOarWorkerDisposeEventSchema.parse({
              type: 'oar.worker.dispose',
              sessionId: row.id,
              runEpoch: row.runEpoch,
            }),
          );
        }
        return;
      }
      await relayFollowupToLiveSession(deps, row, followup, {
        reopenTodo: options.reopenTodo,
        interruptWith: options.interruptWith,
      });
    }
  }
}

function followupRecordPayload(
  record: StreamRecord,
): { readonly clientMessageId: string; readonly payload: Record<string, unknown> } | undefined {
  if (
    record.payload === null ||
    typeof record.payload !== 'object' ||
    Array.isArray(record.payload)
  ) {
    return undefined;
  }
  const payload = record.payload as Record<string, unknown>;
  return typeof payload.clientMessageId === 'string'
    ? { clientMessageId: payload.clientMessageId, payload }
    : undefined;
}

export function noteOarFollowupUserEchoFromRecord(db: Db, record: StreamRecord): void {
  if (record.kind !== 'user') return;
  const parsed = followupRecordPayload(record);
  if (parsed === undefined) return;
  const row = getFollowup(db, record.sessionId, parsed.clientMessageId);
  if (!row || row.userRecordEmitted === 1) return;
  if (row.targetEpoch !== null && row.targetEpoch !== record.runEpoch) return;
  updateFollowup(db, row.id, { userRecordEmitted: 1 });
}

export function markOarFollowupInputRejected(
  db: Db,
  input: { sessionId: string; clientMessageId: string; runEpoch: number },
): void {
  const row = getFollowup(db, input.sessionId, input.clientMessageId);
  if (row?.state !== 'relayed' || row.targetEpoch !== input.runEpoch) return;
  updateFollowup(db, row.id, { state: 'queued_offline' });
}

export function markOarFollowupDeliveredFromRecord(db: Db, record: StreamRecord): void {
  const parsed = followupRecordPayload(record);
  if (parsed === undefined) return;

  if (
    record.kind === 'lifecycle' &&
    parsed.payload.event === 'input_delivery' &&
    (parsed.payload.outcome === 'landed' || parsed.payload.outcome === 'queued')
  ) {
    markFollowupDelivered(db, record.sessionId, parsed.clientMessageId, record.runEpoch);
  }
}

const TERMINAL_NON_RETRIABLE_PREPARE_FAILURES: readonly string[] = [
  'invalid_request',
  'auth',
  'billing',
  'model_unavailable',
];

interface EpochFailure {
  deterministic: boolean;
  historyOnly: boolean;
  cause: string;
}

function epochFailure(store: OarStreamStore, sessionId: string, runEpoch: number): EpochFailure {
  let deterministic = false;
  let historyOnly = false;
  let text = '';
  for (const record of store.readAll(sessionId)) {
    if (record.runEpoch !== runEpoch || record.kind !== 'error') continue;
    if (
      typeof record.payload !== 'object' ||
      record.payload === null ||
      Array.isArray(record.payload)
    ) {
      continue;
    }
    const payload = record.payload as Record<string, unknown>;
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason
        : typeof payload.message === 'string'
          ? payload.message
          : typeof payload.detail === 'string'
            ? payload.detail
            : '';
    if (reason !== '') {
      text = reason;
      if (isAcpHistoryOnlySessionError(reason)) historyOnly = true;
    }
    if (
      payload.code === 'workspace_prepare_failed' ||
      reason.includes(RETRY_PARKED_MARK) ||
      (payload.event === 'runner_refused' &&
        typeof payload.failure === 'string' &&
        TERMINAL_NON_RETRIABLE_PREPARE_FAILURES.includes(payload.failure))
    ) {
      deterministic = true;
    }
  }
  const classified = classifyRetryFailureWithCode(text, null);
  return {
    deterministic: deterministic || (text !== '' && classified.failureClass === 'permanent'),
    historyOnly,
    cause:
      classified.reasonCode === 'unknown' ? `unknown:${text.slice(0, 80)}` : classified.reasonCode,
  };
}

function failedEpochRetryStopped(deps: OarWorkerDispatchDeps, row: SessionRow): boolean {
  if (row.status !== 'failed') return false;
  return (
    listPendingFollowupsForSession(deps.db, row.id).some(
      (followup) => followup.failureStreak >= RETRY_STREAK_LIMIT,
    ) || epochFailure(deps.store, row.id, row.runEpoch).deterministic
  );
}

interface TerminalFollowupPlan {
  followup: FollowupRow;
  delivered: boolean;
  streak?: { failureStreak: number; failureCause: string | null };
  retry: boolean;
}

function planTerminalFollowups(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number; status: string },
): TerminalFollowupPlan[] {
  const hadProgress = epochHasExecutionEvidence(deps.store, input.sessionId, input.runEpoch);
  const failure =
    input.status === 'failed' && !hadProgress
      ? epochFailure(deps.store, input.sessionId, input.runEpoch)
      : null;
  const plans: TerminalFollowupPlan[] = [];
  for (const followup of listPendingFollowupsForSession(deps.db, input.sessionId)) {
    if (followup.targetEpoch !== input.runEpoch) continue;
    if (followup.state === 'resuming' && hadProgress) {
      plans.push({ followup, delivered: true, retry: false });
    } else if (failure === null) {
      plans.push({
        followup,
        delivered: false,
        ...(input.status === 'failed' ? { streak: { failureStreak: 0, failureCause: null } } : {}),
        retry: true,
      });
    } else {
      const failureStreak =
        followup.failureCause === failure.cause ? followup.failureStreak + 1 : 1;
      plans.push({
        followup,
        delivered: false,
        streak: { failureStreak, failureCause: failure.cause },
        retry: !failure.deterministic && failureStreak < RETRY_STREAK_LIMIT,
      });
    }
  }
  return plans;
}

export function failedEpochRetryOwed(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number },
): boolean {
  return planTerminalFollowups(deps, { ...input, status: 'failed' }).some((plan) => plan.retry);
}

export async function resumeRelayedFollowupsOnTerminalStatus(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number; status: string },
): Promise<void> {
  if (!isSettledOarFollowupStatus(input.status)) return;
  const plans = planTerminalFollowups(deps, input);
  for (const plan of plans) {
    updateFollowup(
      deps.db,
      plan.followup.id,
      plan.delivered
        ? { state: 'delivered', userRecordEmitted: 1 }
        : { state: 'queued_offline', targetEpoch: null, ...plan.streak },
    );
  }
  if (plans.some((plan) => plan.retry)) await drainOarSessionFollowups(deps, input.sessionId);
}

export async function drainQueuedOarFollowupsForMachine(
  deps: OarWorkerDispatchDeps,
  machineId: string,
): Promise<void> {
  const sessionIds = new Set(
    listQueuedFollowupsForMachine(deps.db, machineId).map((r) => r.sessionId),
  );
  for (const sessionId of sessionIds) {
    const row = sessionRow(deps.db, sessionId);
    if (row !== undefined && failedEpochRetryStopped(deps, row)) continue;
    await drainOarSessionFollowups(deps, sessionId, { resendInFlight: true });
  }
}

export function relayOarWorkerInputSync(
  deps: { machineHub?: SessionHub | undefined },
  row: { id: string; machineId: string | null; status: string; runEpoch: number },
  text: string,
  clientMessageId?: string,
  options?: {
    origin?: InputOrigin | undefined;
    interrupt?: boolean | undefined;
  },
): void {
  if (
    row.machineId === null ||
    deps.machineHub === undefined ||
    !deps.machineHub.isConnected(row.machineId)
  ) {
    throw new HttpError(409, 'Runner is offline.');
  }
  const event = machineOarWorkerInputEventSchema.parse({
    type: 'oar.worker.input',
    sessionId: row.id,
    runEpoch: row.runEpoch,
    text,
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(options?.origin !== undefined ? { origin: options.origin } : {}),
    ...(options?.interrupt === true ? { interrupt: true } : {}),
  });
  if (!deps.machineHub.sendToMachine(row.machineId, event)) {
    throw new HttpError(409, 'Runner is offline.');
  }
}

export async function appendFollowupToParkedOfflineSession(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId' | 'store' | 'logger'>,
  row: SessionRow,
  body: { text: string; clientMessageId?: string; attachmentIds?: readonly string[] },
  opts?: {
    origin?: 'user' | 'coordinator' | 'system';
    grantAttachmentIds?: readonly string[];
    grantAttachmentTexts?: readonly string[];
  },
): Promise<{ ok: true; queued: true }> {
  const clientMessageId = body.clientMessageId ?? `auto-${newRecordId()}`;
  const existingMeta = deps.store.readSessionMetadata(row.id) ?? {};
  const priorIds = existingMeta.parkedFollowupIds ?? [];
  if (priorIds.includes(clientMessageId)) {
    return { ok: true, queued: true };
  }
  const basePrompt = existingMeta.prompt?.trim() ?? '';
  const addition = body.text.trim();
  const nextPrompt = basePrompt
    ? addition
      ? `${basePrompt}\n\n[Follow-up added before start]\n${addition}`
      : basePrompt
    : addition;
  const origin = opts?.origin ?? 'user';
  const nextOwnerInputs =
    origin === 'user'
      ? [...(existingMeta.ownerInputs ?? []), { text: body.text, at: nowMs() }].slice(-100)
      : existingMeta.ownerInputs;
  deps.store.writeSessionMetadata(row.id, {
    ...existingMeta,
    ...(nextPrompt ? { prompt: nextPrompt } : {}),
    ...(nextOwnerInputs !== undefined ? { ownerInputs: nextOwnerInputs } : {}),
    parkedFollowupIds: [...priorIds, clientMessageId].slice(-100),
  });
  if (origin === 'user') {
    try {
      grantWorkerAttachments(deps, row.id, {
        texts: opts?.grantAttachmentTexts ?? [body.text],
        attachmentIds: [...(body.attachmentIds ?? []), ...(opts?.grantAttachmentIds ?? [])],
        verify: true,
      });
    } catch (err) {
      deps.logger?.warn(
        { err, sessionId: row.id },
        'failed to grant worker attachments on followup reopen',
      );
    }
  } else if (opts?.grantAttachmentIds !== undefined && opts.grantAttachmentIds.length > 0) {
    try {
      grantWorkerAttachments(deps, row.id, {
        attachmentIds: opts.grantAttachmentIds,
        verify: true,
      });
    } catch (err) {
      deps.logger?.warn(
        { err, sessionId: row.id },
        'failed to grant explicit worker attachments on followup reopen',
      );
    }
  }
  const alreadyRecorded = deps.store
    .readAll(row.id)
    .some(
      (record) =>
        record.kind === 'user' &&
        (record.payload as { clientMessageId?: string })?.clientMessageId === clientMessageId,
    );
  if (!alreadyRecorded) {
    await appendServerOarRecords(deps.store, {
      sessionId: row.id,
      runEpoch: row.runEpoch,
      records: [
        {
          kind: 'user' as const,
          payload: {
            text: body.text,
            clientMessageId,
            origin,
          },
        },
      ],
    });
  }
  return { ok: true, queued: true };
}

export async function relayOarWorkerInput(
  deps: OarWorkerDispatchDeps,
  sessionId: string,
  body: OarWorkerInputRequest,
  opts?: {
    origin?: 'user' | 'coordinator' | 'system';
    grantAttachmentIds?: readonly string[];
    grantAttachmentTexts?: readonly string[];
  },
): Promise<{ ok: true; queued?: boolean }> {
  const origin = opts?.origin ?? 'user';
  const row = sessionRow(deps.db, sessionId);
  if (!row || row.teamId !== deps.teamId) throw notFound(`OAR session ${sessionId}`);
  if (row.projectId !== null) assertProjectWritable(deps.db, row.teamId, row.projectId);
  if (row.machineId === null && row.status === 'parked_offline') {
    return appendFollowupToParkedOfflineSession(deps, row, body, opts);
  }
  const machineId =
    row.machineId ??
    (row.status === 'rate_limited' ? (resolveFollowupRunner(deps, row)?.id ?? null) : null);
  if (machineId === null) throw new HttpError(409, 'OAR session has no runner.');
  const clientMessageId = body.clientMessageId ?? `auto-${newRecordId()}`;
  const insertNewFollowup = (state: FollowupState, targetEpoch: number | null): FollowupRow => {
    const followup = insertFollowup(deps.db, {
      sessionId,
      teamId: row.teamId,
      machineId,
      clientMessageId,
      text: body.text,
      origin,
      state,
      targetEpoch,
      userRecordEmitted: false,
    });
    if (origin === 'user') {
      try {
        grantWorkerAttachments(deps, sessionId, {
          texts: opts?.grantAttachmentTexts ?? [body.text],
          attachmentIds: [...(body.attachmentIds ?? []), ...(opts?.grantAttachmentIds ?? [])],
          verify: true,
        });
      } catch (err) {
        deps.logger?.warn(
          { err, sessionId },
          'failed to grant worker attachments on live followup',
        );
      }
      try {
        if (state !== 'queued_turn') recordOwnerInput(deps, sessionId, body.text);
      } catch (err) {
        deps.logger?.warn(
          { err, sessionId },
          'failed to persist owner input metadata on live followup',
        );
      }
    } else if (opts?.grantAttachmentIds !== undefined && opts.grantAttachmentIds.length > 0) {
      try {
        grantWorkerAttachments(deps, sessionId, {
          attachmentIds: opts.grantAttachmentIds,
          verify: true,
        });
      } catch (err) {
        deps.logger?.warn(
          { err, sessionId },
          'failed to grant explicit worker attachments on live followup',
        );
      }
    }
    return followup;
  };

  if (body.arrival === 'queue' && !turnIsOver(row.status)) {
    if (getFollowup(deps.db, sessionId, clientMessageId) === undefined) {
      insertNewFollowup('queued_turn', null);
      deps.hub?.publish?.(row.teamId, () => ({ type: 'session.updated' }));
    }
    return { ok: true, queued: true };
  }
  if (origin === 'user' && row.mergeConflict?.state === 'stuck') {
    deps.db.update(session).set({ mergeConflict: null }).where(eq(session.id, sessionId)).run();
  }
  if (row.status === 'failed' && origin === 'user') {
    for (const stopped of listPendingFollowupsForSession(deps.db, sessionId)) {
      updateFollowup(deps.db, stopped.id, { failureStreak: 0, failureCause: null });
    }
  }

  if (!isQuestionOutcomeClientMessageId(clientMessageId)) {
    const humanOrigin = origin === 'user';
    closeTaskCardsForSession(
      { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
      sessionId,
      humanOrigin ? ASK_CLOSED_BY_MESSAGE_REASON : AGENT_TURN_END_REASON,
      {
        includeParked: true,
        parkedOnly: !humanOrigin,
        questionOnly: humanOrigin,
        cancelKind: humanOrigin ? 'superseded_by_message' : 'turn_ended',
        ...(humanOrigin ? { supersededByMessage: body.text } : {}),
      },
    );
  }
  const interruptWith = body.arrival === 'interrupt' ? clientMessageId : undefined;
  const existing = getFollowup(deps.db, sessionId, clientMessageId);
  if (existing?.state === 'queued_turn') {
    releaseQueuedFollowup(deps, row.teamId, existing);
    await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true, interruptWith });
    return { ok: true };
  }
  if (existing) {
    const runnerOnline = deps.machineHub.isConnected(machineId);
    if (existing.state === 'delivered') return { ok: true };
    if (!runnerOnline) return { ok: true, queued: true };
    if (existing.state === 'queued_offline') {
      await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true });
      return { ok: true };
    }

    if (existing.targetEpoch === row.runEpoch) {
      if (existing.state === 'relayed' && isLiveOarInputStatus(row.status)) return { ok: true };
      if (existing.state === 'resuming') return { ok: true };
    }
    updateFollowup(deps.db, existing.id, { state: 'queued_offline', targetEpoch: null });
    await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true });
    return { ok: true };
  }
  if (!deps.machineHub.isConnected(machineId)) {
    let effectiveRow = row;
    if (row.status === 'warm_idle') {
      effectiveRow = await deps.store.updateSessionStatus({
        sessionId: row.id,
        status: 'disposed',
      });
    }
    const followup = insertNewFollowup('queued_offline', null);
    return queueFollowupOffline(deps, effectiveRow, followup);
  }

  if (isStoppingOarStatus(row.status)) {
    insertNewFollowup('queued_offline', null);
    return { ok: true, queued: true };
  }

  if (isSettledOarFollowupStatus(row.status)) {
    insertNewFollowup('queued_offline', null);
    await drainOarSessionFollowups(deps, sessionId, { allowTerminalRetry: true });
    return { ok: true };
  }

  if (!isLiveOarInputStatus(row.status)) {
    const followup = insertNewFollowup('queued_offline', null);
    return queueFollowupOffline(deps, row, followup);
  }

  const shipFollowup = pendingShipForFollowup(deps, sessionId, clientMessageId);
  if (shipFollowup !== null) {
    insertNewFollowup('queued_offline', null);
    if (row.status === 'warm_idle') disposeWarmIdleForShip(deps, row);
    return { ok: true, queued: true };
  }

  if (listPendingFollowupsForSession(deps.db, sessionId).length > 0) {
    const followup = insertNewFollowup('queued_offline', null);
    await drainOarSessionFollowups(deps, sessionId, { interruptWith });
    const drained = getFollowup(deps.db, sessionId, followup.clientMessageId);
    return { ok: true, ...(drained?.state === 'queued_offline' ? { queued: true } : {}) };
  }

  const followup = insertNewFollowup('relayed', row.runEpoch);
  return relayFollowupToLiveSession(deps, row, followup, { interruptWith });
}
