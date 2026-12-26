import {
  type AnswerQuestionOutcome,
  askSideQuestion as askRuntimeSideQuestion,
  buildInterruptDeliverOptions,
  type ContextBreakdown,
  type ModelRequest,
  type OarSessionForkResult,
  runtimeInputIdForClientMessage,
  type SideQuestionResult,
  type UserQuestionAnswer,
} from '@cairn/oar-runtime';
import { canonicalHarnessWireModel, parseAcpWireModel } from '@cairn/shared';
import { and, asc, desc, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { chiefMessage, chiefThread, coordinatorInput } from '../../../db/schema.js';
import { HttpError } from '../../../lib/errors.js';
import { wakeCoordinator } from '../coordinator-context.js';
import {
  consumeCoordinatorInput,
  formatCoalescedUserMessages,
  inputRequestId,
  promoteOrphanedPendingSteers,
} from '../coordinator-inputs.js';
import { settleChiefActiveRun } from '../coordinator-turns.js';
import type { CoordinatorHarnessRuntime } from '../oar-coordinator-runtime.js';
import {
  applyReadyShadowSwap,
  scheduleBackgroundCompaction,
  schedulePreTtlIdleCompaction,
} from './compaction.js';
import {
  disposeManagedSession,
  disposeThreadSession,
  reopenFreshSession,
} from './session-lifecycle.js';
import type { CoordinatorHarnessReport, ManagedThreadSession, SupervisorState } from './types.js';

export async function contextBreakdown(
  state: SupervisorState,
  threadId: string,
): Promise<ContextBreakdown | null> {
  const managed = state.threads.get(threadId);
  if (!managed?.live.contextBreakdown) return null;
  return managed.live.contextBreakdown();
}

type SwitchModelOrEffortOptions = {
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
};

type SwitchModelOrEffortResult = {
  readonly ok: boolean;
  readonly mode: 'hot_switch' | 'cold_reopen' | 'unchanged';
  readonly reason?: string;
};

async function applyModelOrEffortSwitch(
  state: SupervisorState,
  threadId: string,
  managed: ManagedThreadSession,
  opts: SwitchModelOrEffortOptions,
): Promise<SwitchModelOrEffortResult> {
  if (opts.runtime !== undefined && opts.runtime !== managed.runtime) {
    await disposeThreadSession(state, threadId);
    return { ok: true, mode: 'cold_reopen' };
  }
  const wireModel =
    opts.model !== undefined
      ? canonicalHarnessWireModel(managed.runtime, opts.model, opts.provider)
      : undefined;
  const acpAgentChanged =
    wireModel !== undefined &&
    managed.runtime === 'acp' &&
    parseAcpWireModel(managed.model)?.agentId !== parseAcpWireModel(wireModel)?.agentId;
  const modelChanged = wireModel !== undefined && wireModel !== managed.model;
  const effortChanged = opts.effort !== undefined && opts.effort !== managed.effort;

  if (!acpAgentChanged && !modelChanged && !effortChanged) {
    return { ok: true, mode: 'unchanged' };
  }

  let hotSwitched = false;
  let needsColdReopen = acpAgentChanged;

  if (!needsColdReopen && managed.live.configure) {
    const config = {
      ...(modelChanged ? { model: wireModel } : {}),
      ...(effortChanged ? { effort: opts.effort } : {}),
    };
    const outcome = await managed.live.configure(config);
    if (outcome.kind === 'accepted') {
      if (modelChanged) managed.model = wireModel;
      if (effortChanged) managed.effort = opts.effort;
      hotSwitched = true;
    } else {
      needsColdReopen = true;
    }
  } else if (!needsColdReopen) {
    if (modelChanged) {
      if (managed.live.setModel) {
        const outcome = await managed.live.setModel(wireModel);
        if (outcome.kind === 'accepted') {
          managed.model = wireModel;
          hotSwitched = true;
        } else {
          needsColdReopen = true;
        }
      } else {
        needsColdReopen = true;
      }
    }
    if (effortChanged && !needsColdReopen) {
      if (managed.live.setEffort) {
        const outcome = await managed.live.setEffort(opts.effort);
        if (outcome.kind === 'accepted') {
          managed.effort = opts.effort;
          hotSwitched = true;
        } else {
          needsColdReopen = true;
        }
      } else {
        needsColdReopen = true;
      }
    }
  }

  if (needsColdReopen) {
    if (wireModel !== undefined) managed.model = wireModel;
    if (opts.effort !== undefined) managed.effort = opts.effort;
    await reopenFreshSession(state, managed);
    managed.pendingHandoff = true;
    return { ok: true, mode: 'cold_reopen' };
  }
  return { ok: true, mode: hotSwitched ? 'hot_switch' : 'unchanged' };
}

export async function switchModelOrEffort(
  state: SupervisorState,
  threadId: string,
  opts: SwitchModelOrEffortOptions,
): Promise<SwitchModelOrEffortResult> {
  const managed = state.threads.get(threadId);
  if (!managed) return { ok: true, mode: 'unchanged' };
  if (managed.inFlight !== null) {
    throw new HttpError(409, 'chief thread turn in flight');
  }
  if (managed.switchInProgress) {
    return new Promise<SwitchModelOrEffortResult>((resolve, reject) => {
      if (managed.pendingSwitch === null) {
        managed.pendingSwitch = { opts: { ...opts }, waiters: [{ resolve, reject }] };
      } else {
        managed.pendingSwitch.opts = { ...managed.pendingSwitch.opts, ...opts };
        managed.pendingSwitch.waiters.push({ resolve, reject });
      }
    });
  }
  if (managed.processingQueue) {
    throw new HttpError(409, 'chief thread turn in flight');
  }
  if (opts.runtime !== undefined && opts.runtime !== managed.runtime) {
    await disposeThreadSession(state, threadId);
    return { ok: true, mode: 'cold_reopen' };
  }
  managed.switchInProgress = true;
  managed.processingQueue = true;
  let firstResult: SwitchModelOrEffortResult;
  try {
    firstResult = await applyModelOrEffortSwitch(state, threadId, managed, opts);
  } catch (error) {
    const pending = managed.pendingSwitch;
    managed.pendingSwitch = null;
    if (pending) {
      for (const waiter of pending.waiters) waiter.reject(error);
    }
    managed.switchInProgress = false;
    managed.processingQueue = false;
    void drainQueue(state, managed);
    throw error;
  }

  // Drain any coalesced latest-wins switches that arrived while switching.
  void (async () => {
    try {
      while (managed.pendingSwitch !== null) {
        const batch = managed.pendingSwitch;
        managed.pendingSwitch = null;
        if (state.threads.get(threadId) !== managed) {
          for (const waiter of batch.waiters) {
            waiter.resolve({ ok: true, mode: 'unchanged' });
          }
          continue;
        }
        try {
          const result = await applyModelOrEffortSwitch(state, threadId, managed, batch.opts);
          for (const waiter of batch.waiters) waiter.resolve(result);
        } catch (error) {
          for (const waiter of batch.waiters) waiter.reject(error);
        }
      }
    } finally {
      managed.switchInProgress = false;
      managed.processingQueue = false;
      void drainQueue(state, managed);
    }
  })();

  return firstResult;
}

export async function askSideQuestion(
  state: SupervisorState,
  threadId: string,
  question: string,
  model?: string,
): Promise<SideQuestionResult> {
  const managed = state.threads.get(threadId);
  if (!managed?.live.runtimeImpl || !managed.live.installation) {
    return { kind: 'failed', reason: 'no_live_coordinator_session' };
  }
  return askRuntimeSideQuestion(managed.live.runtimeImpl, managed.live.installation, {
    sessionId: managed.live.runtimeSessionId,
    cwd: managed.cwd,
    question,
    ...(model !== undefined ? { model } : {}),
  });
}

export function harnessReport(
  state: SupervisorState,
  threadId: string,
): CoordinatorHarnessReport | null {
  const managed = state.threads.get(threadId);
  if (!managed) return null;
  return {
    runtime: managed.runtime,
    droppedOptions: managed.live.harness.droppedOptions,
    degradations: managed.live.harness.degradations,
    compactions: [...managed.compactions],
  };
}

export async function drainQueue(
  state: SupervisorState,
  managed: ManagedThreadSession,
): Promise<void> {
  if (state.threads.get(managed.threadId) !== managed) return;
  if (managed.processingQueue || managed.inFlight !== null) return;
  managed.processingQueue = true;
  let drained = false;
  try {
    while (
      state.threads.get(managed.threadId) === managed &&
      managed.queue.length > 0 &&
      managed.inFlight === null
    ) {
      applyReadyShadowSwap(state, managed);
      const next = managed.queue.shift();
      if (!next) break;
      drained = true;
      try {
        const result = await state.ops.executeTurn(managed, next.input);
        next.resolve(result);
      } catch (error) {
        next.reject(error);
      }
    }
  } finally {
    managed.processingQueue = false;
    if (
      drained &&
      state.threads.get(managed.threadId) === managed &&
      managed.inFlight === null &&
      managed.queue.length === 0
    ) {
      if (managed.compactDue) {
        scheduleBackgroundCompaction(state, managed);
      } else {
        schedulePreTtlIdleCompaction(state, managed);
      }
    }
  }
}

/** Stop the active Coordinator turn on `threadId` and flush the stream. */

export async function stopTurn(
  state: SupervisorState,
  threadId: string,
  _messageId?: string,
): Promise<{ delegated: boolean }> {
  const managed = state.threads.get(threadId);
  if (!managed || managed.inFlight === null) {
    const opening = state.openingTurns.get(threadId);
    if (opening !== undefined) {
      opening.aborted = true;
      opening.reason = 'Stopped by owner';
      await opening.done;
      promoteOrphanedPendingSteers(state.deps.db, threadId);
      const hasPendingDbInput =
        state.deps.db
          .select({ id: coordinatorInput.id })
          .from(coordinatorInput)
          .where(
            and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')),
          )
          .limit(1)
          .get() !== undefined;
      if (hasPendingDbInput) {
        wakeCoordinator(threadId);
      } else if (!state.ops.hasActiveTurn(threadId)) {
        settleChiefActiveRun(state.deps.db, threadId);
        const teamId = state.deps.db
          .select({ teamId: chiefThread.teamId })
          .from(chiefThread)
          .where(eq(chiefThread.id, threadId))
          .get()?.teamId;
        if (teamId !== undefined) {
          state.deps.hub?.publish(teamId, () => ({ type: 'chief.updated' }));
        }
      }
      return { delegated: true };
    }
    throw new HttpError(409, 'no chief turn in flight (Coordinator 当前没有在回复)');
  }
  const queued = managed.queue.splice(0);
  state.threads.delete(threadId);
  managed.inFlight.abort('Stopped by owner');
  await disposeManagedSession(state, threadId, managed);

  if (queued.length > 0) {
    void (async () => {
      for (const next of queued) {
        try {
          const result = await state.ops.runTurn(next.input);
          next.resolve(result);
        } catch (error) {
          next.reject(error);
        }
      }
    })();
  }

  promoteOrphanedPendingSteers(state.deps.db, threadId);
  const hasPendingDbInput =
    state.deps.db
      .select({ id: coordinatorInput.id })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
      .limit(1)
      .get() !== undefined;
  if (hasPendingDbInput) {
    wakeCoordinator(threadId);
  } else if (queued.length === 0 && !state.ops.hasActiveTurn(threadId)) {
    settleChiefActiveRun(state.deps.db, threadId);
    state.deps.hub?.publish(managed.teamId, () => ({ type: 'chief.updated' }));
  }

  return { delegated: true };
}

function cutsIn(state: SupervisorState, ownerIds: readonly string[]): boolean {
  if (ownerIds.length === 0) return false;
  return (
    state.deps.db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(and(inArray(chiefMessage.id, [...ownerIds]), eq(chiefMessage.delivery, 'interrupt')))
      .limit(1)
      .get() !== undefined
  );
}

export async function deliverPendingSteers(
  state: SupervisorState,
  threadId: string,
  stepId: string,
): Promise<{ steered: boolean }> {
  const managed = state.threads.get(threadId);
  if (!managed || managed.inFlight === null) return { steered: false };
  const delivery = managed.steerDeliveries.then(async () => {
    const stillRunning = () =>
      state.threads.get(threadId) === managed &&
      managed.inFlight !== null &&
      managed.inFlight.messageId === stepId;
    if (!stillRunning()) return { steered: false };
    let steered = false;
    while (stillRunning()) {
      const pendingRows = state.deps.db
        .select()
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.threadId, threadId),
            eq(coordinatorInput.stepId, stepId),
            eq(coordinatorInput.kind, 'steer'),
            eq(coordinatorInput.state, 'pending'),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
      const firstRow = pendingRows[0];
      if (firstRow === undefined) break;
      const batchOwnerIds = [...new Set(pendingRows.flatMap((row) => row.ownerMessageIds ?? []))];
      const batchContents = pendingRows.map((row) => row.content);
      const shouldCutIn = pendingRows.some((row) => cutsIn(state, row.ownerMessageIds ?? []));
      const priorUnanswered = managed.inFlight?.unansweredUserPrompts?.() ?? [];
      const isPreOutputCoalesce =
        shouldCutIn &&
        !(managed.inFlight?.hasVisibleOutput?.() ?? false) &&
        priorUnanswered.length > 0;
      const coalescedPrompts = isPreOutputCoalesce
        ? [...priorUnanswered, ...batchContents]
        : [...batchContents];
      const deliveredPrompt = formatCoalescedUserMessages(coalescedPrompts);
      managed.inFlight?.beginInterruptDelivery?.({
        cutsIn: shouldCutIn,
        coalesceUnshown: isPreOutputCoalesce,
      });
      try {
        let landed: 'prompted' | 'queued' | 'steered' | 'rejected' = 'rejected';
        let deliveredRejected = false;
        try {
          const input = { inputId: runtimeInputIdForClientMessage(firstRow.id) };
          const result = shouldCutIn
            ? await managed.live.cutIn(deliveredPrompt, input)
            : await managed.live.deliver(deliveredPrompt, buildInterruptDeliverOptions(input));
          landed = result.landed;
          deliveredRejected = result.landed === 'rejected';
        } finally {
          managed.inFlight?.endInterruptDelivery?.({
            landed,
            promptText: deliveredPrompt,
            coalescedPrompts,
          });
        }
        if (deliveredRejected) break;
        let consumedAny = false;
        for (const row of pendingRows) {
          try {
            consumeCoordinatorInput(state.deps.db, inputRequestId(row));
            consumedAny = true;
          } catch (error) {
            if (error instanceof HttpError && error.status === 409) continue;
            throw error;
          }
        }
        if (!consumedAny) continue;
        steered = true;
        if (!stillRunning()) break;
        if (batchOwnerIds.length > 0) {
          managed.inFlight?.unsuppressStream?.();
          const merged = new Set(managed.turnOwnerMessageIdsRef.current);
          for (const id of batchOwnerIds) merged.add(id);
          managed.turnOwnerMessageIdsRef.current = [...merged];
        }
        if (!isPreOutputCoalesce) {
          const earliestOwner =
            batchOwnerIds.length > 0
              ? state.deps.db
                  .select({ id: chiefMessage.id, createdAt: chiefMessage.createdAt })
                  .from(chiefMessage)
                  .where(
                    and(
                      eq(chiefMessage.threadId, threadId),
                      inArray(chiefMessage.id, batchOwnerIds),
                    ),
                  )
                  .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
                  .get()
              : undefined;
          const earliestOwnerAt = earliestOwner?.createdAt ?? firstRow.createdAt;
          const priorRow =
            batchOwnerIds.length > 0
              ? state.deps.db
                  .select({ createdAt: chiefMessage.createdAt })
                  .from(chiefMessage)
                  .where(
                    and(
                      eq(chiefMessage.threadId, threadId),
                      notInArray(chiefMessage.id, batchOwnerIds),
                      lt(chiefMessage.createdAt, earliestOwnerAt + 1),
                    ),
                  )
                  .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
                  .limit(1)
                  .get()
              : undefined;
          const priorAt = priorRow?.createdAt;
          const priorSealedAt = managed.inFlight?.maxSealedAt?.() ?? null;
          const baseSealAt =
            priorAt !== undefined
              ? Math.max(priorAt, earliestOwnerAt - 1)
              : Math.max(1, earliestOwnerAt - 1);
          const sealAt = priorSealedAt !== null ? Math.max(baseSealAt, priorSealedAt) : baseSealAt;
          const bumpedOwners = batchOwnerIds.length > 0 && sealAt >= earliestOwnerAt;
          if (bumpedOwners) {
            const bumpedAt = sealAt + 1;
            state.deps.db
              .update(chiefMessage)
              .set({ createdAt: bumpedAt })
              .where(
                and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, batchOwnerIds)),
              )
              .run();
            managed.inFlight?.noteMinNextCreatedAt?.(bumpedAt + 1);
          }
          const sealedNow = managed.inFlight?.sealPreSteerText?.(sealAt, firstRow.id) === true;
          if (bumpedOwners && !sealedNow) {
            const updatedOwners = state.deps.db
              .select({
                id: chiefMessage.id,
                role: chiefMessage.role,
                content: chiefMessage.content,
                createdAt: chiefMessage.createdAt,
                projectId: chiefMessage.projectId,
                clientMessageId: chiefMessage.clientMessageId,
                origin: chiefMessage.origin,
              })
              .from(chiefMessage)
              .where(
                and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, batchOwnerIds)),
              )
              .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
              .all();
            for (const ownerRow of updatedOwners) {
              state.deps.convHub?.publishMessage(threadId, ownerRow);
            }
          }
        }
      } finally {
        managed.inFlight?.replayHeldSinceCut?.();
      }
    }
    if (steered) {
      if (stillRunning()) managed.inFlight?.refreshActivity?.();
      state.deps.hub?.publish(managed.teamId, () => ({ type: 'chief.updated' }));
    }
    return { steered };
  });
  managed.steerDeliveries = delivery.then(
    () => undefined,
    () => undefined,
  );
  return delivery;
}

/**
 * Withdraw a runtime-queued input on a live Coordinator OAR session via OAR S3
 * `Session.withdraw(inputId)`. Returns `{ withdrawn: false }` when the thread has no
 * live session or the underlying runtime does not support native withdrawal.
 */

export async function withdrawQueuedInput(
  state: SupervisorState,
  threadId: string,
  inputId: string,
): Promise<{ withdrawn: boolean; reason?: string }> {
  const managed = state.threads.get(threadId);
  if (!managed?.live.withdraw) {
    return { withdrawn: false, reason: 'runtime_withdraw_unsupported' };
  }
  const outcome = await managed.live.withdraw(runtimeInputIdForClientMessage(inputId));
  return outcome.kind === 'accepted'
    ? { withdrawn: true }
    : { withdrawn: false, reason: outcome.reason };
}

export async function lastModelRequest(
  state: SupervisorState,
  threadId: string,
): Promise<ModelRequest | null> {
  const managed = state.threads.get(threadId);
  if (!managed?.live.lastModelRequest) return null;
  try {
    return await managed.live.lastModelRequest();
  } catch {
    return null;
  }
}

export async function answerNativeQuestion(
  state: SupervisorState,
  threadId: string,
  requestId: string,
  answer: UserQuestionAnswer,
): Promise<AnswerQuestionOutcome> {
  const managed = state.threads.get(threadId);
  if (!managed?.live.answerQuestion) {
    return {
      kind: 'rejected',
      requestId,
      code: 'unsupported',
      reason: 'live coordinator session does not support host-answered user questions',
    };
  }
  return managed.live.answerQuestion(requestId, answer);
}

export async function forkThreadSession(
  state: SupervisorState,
  threadId: string,
  options?: { readonly through?: string },
): Promise<OarSessionForkResult> {
  const managed = state.threads.get(threadId);
  if (!managed) {
    return {
      ok: false,
      code: 'fork_unsupported',
      reason: 'no live coordinator session for thread',
    };
  }
  return managed.live.forkSession(options);
}
