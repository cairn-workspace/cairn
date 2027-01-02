import {
  ACCOUNT_SWITCH_EVENT,
  type AccountSwitchReason,
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
  parseStoredCapabilities,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { machine, session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import {
  isModelConfirmationMismatchError,
  markAccountModelIneligible,
} from '../../machines/account-model-ineligibility.js';
import {
  acquireAccountDispatchReservation,
  collectSharedInFlightByAccountId,
} from '../../machines/account-pool-routing.js';
import { renewAccountReadings } from '../../machines/machine-account-quota-ensure-fresh.js';
import { machineRowDisplayName } from '../../machines/machine-display.js';
import {
  isRunnerVendorAccountUsable,
  resolveNextRunnerVendorAccount,
} from '../../machines/runner-account-eligibility.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import {
  buildOarWorkerEventPlan,
  emitFollowupEpochRestartUserEcho,
  type OarWorkerDispatchDeps,
  resolveFollowupEpochRestartInTransaction,
} from '../../runtime/oar/oar-worker-dispatch.js';
import { writeSessionStatus } from '../../runtime/oar/session-writers.js';
import type { AppContext } from '../../system/context.js';
import {
  currentManualSelectionSeq,
  currentSettingDisableSeq,
  noteAutomaticSwitchingDisabled,
  noteManualAccountSelection,
  recordTurnAccountFailure,
  recordTurnAccountSwitchCommit,
  recordVendorRateLimitFailure,
  revalidateSwitchDestination,
} from './account-circuit-breaker.js';

export { noteManualAccountSelection };

import { appendAccountSwitchStreamRecord } from '../../runtime/oar/oar-lifecycle-records.js';
import {
  buildWorkerHandoffContinuationBrief,
  composeHandoffPromptWithOrigin,
  HANDOFF_SUMMARIZE_TIMEOUT_MS,
  handoffSummarizerOf,
} from '../../runtime/oar/oar-session-handoff.js';
import {
  isTeamAutomaticAccountSwitchingEnabled,
  retireRunnerAccountOnQuota,
} from './account-switch-effects.js';
import {
  evaluateSessionAccountSwitchEligibility,
  sessionProjectId,
  withOarSessionAccount,
} from './automatic-account-switch-eligibility.js';
import {
  confirmPendingAccountSwitchNotice,
  emitConfirmedAccountSwitchNotice,
  registerPendingConfirmedAccountSwitchNotice,
  takePendingConfirmedAccountSwitchNotice,
} from './automatic-account-switch-notice.js';
import {
  holdAccountUntilQuotaReset,
  parkSessionAsQuotaRateLimited,
  publishTeamAccountSwitchEvent,
  quotaHoldResetAt,
  resolveSessionFromAccountId,
  suspendAccountOnProviderVerdict,
} from './automatic-account-switch-records.js';
import {
  isQuotaOrRateLimitError,
  type QuotaWaitDeps,
  releaseOarQuotaWaitForHandoff,
} from './quota-wait.js';

export {
  accountVendorOfHarnessRuntime,
  evaluateSessionAccountSwitchEligibility,
  holdAccountUntilQuotaReset,
  suspendAccountOnProviderVerdict,
  withOarSessionAccount,
};

type SessionRow = typeof session.$inferSelect;
type MachineRow = typeof machine.$inferSelect;

interface PendingAutomaticAccountSwitch {
  readonly sessionId: string;
  readonly runEpoch: number;
  readonly teamId: string;
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly fromAccountId: string;
  readonly baselineManualSelectionSeq: number;
  readonly baselineSettingDisableSeq: number;
  readonly resetsAt: number | null;
  readonly errorPayload: Record<string, unknown>;
  readonly failoverKind?: 'quota' | 'model_mismatch' | undefined;
}

const pendingAutomaticSwitches = new Map<string, PendingAutomaticAccountSwitch>();
function pendingSwitchKey(sessionId: string, runEpoch: number): string {
  return `${sessionId}:${runEpoch}`;
}

export function isSessionSwitchingAccount(sessionId: string, runEpoch: number): boolean {
  return pendingAutomaticSwitches.has(pendingSwitchKey(sessionId, runEpoch));
}

function hasOtherAccountFor(
  store: OarStreamStore,
  sessionId: string,
  caps: ReturnType<typeof parseStoredCapabilities>,
  vendor: AccountVendor,
  fromAccountId: string,
  machineId: string,
): boolean {
  const scope = { vendor, model: store.readSessionMetadata(sessionId)?.model };
  return (
    resolveNextRunnerVendorAccount(caps?.accounts?.[vendor], fromAccountId, nowMs(), scope, {
      machineId,
      role: 'worker',
    }) !== null
  );
}

/** Record an explicit owner active-account selection change so in-flight automatic switches abort. */
/** Record an owner change to `automaticAccountSwitching` (Orca setting disable floor). */
export function noteAutomaticAccountSwitchingChanged(teamId: string, enabled: boolean): void {
  if (!enabled) {
    noteAutomaticSwitchingDisabled(teamId);
  }
}

/**
 * Called during `/api/machine/oar/sessions/:id/append` when an error record matches
 * `isQuotaOrRateLimitError`. When `automaticAccountSwitching` is enabled for the team,
 * queues the automatic switch until `/status` finishes the current turn.
 */
export function noteConfirmedQuotaLimitOnAppend(
  ctx: AppContext,
  input: {
    row: SessionRow;
    runEpoch: number;
    store: OarStreamStore;
    payload: Record<string, unknown>;
  },
): { handledByAutomaticSwitch: boolean } {
  if (input.row.kind !== 'worker' || input.row.machineId === null) {
    return { handledByAutomaticSwitch: false };
  }
  if (!isTeamAutomaticAccountSwitchingEnabled(ctx, input.row.teamId)) {
    return { handledByAutomaticSwitch: false };
  }
  const vendor = accountVendorOfHarnessRuntime(input.row.runtime);
  if (vendor === null) {
    return { handledByAutomaticSwitch: false };
  }
  const key = pendingSwitchKey(input.row.id, input.runEpoch);
  if (pendingAutomaticSwitches.has(key)) {
    return { handledByAutomaticSwitch: true };
  }
  const machineRow = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, input.row.machineId), eq(machine.teamId, input.row.teamId)))
    .get();
  const caps = parseStoredCapabilities(machineRow?.capabilities);
  const fromAccountId = resolveSessionFromAccountId(input.store, input.row.id, caps, vendor);
  if (
    !hasOtherAccountFor(input.store, input.row.id, caps, vendor, fromAccountId, input.row.machineId)
  ) {
    return { handledByAutomaticSwitch: false };
  }
  pendingAutomaticSwitches.set(key, {
    sessionId: input.row.id,
    runEpoch: input.runEpoch,
    teamId: input.row.teamId,
    machineId: input.row.machineId,
    vendor,
    fromAccountId,
    baselineManualSelectionSeq: currentManualSelectionSeq(
      input.row.teamId,
      input.row.machineId,
      vendor,
    ),
    baselineSettingDisableSeq: currentSettingDisableSeq(input.row.teamId),
    resetsAt: quotaHoldResetAt(input.payload, nowMs()),
    errorPayload: input.payload,
  });

  publishTeamAccountSwitchEvent(ctx, {
    teamId: input.row.teamId,
    machineId: input.row.machineId,
    vendor,
    fromAccountId,
    state: 'switching',
    automatic: true,
    sessionIds: [input.row.id],
  });
  ctx.hub.publish(input.row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  return { handledByAutomaticSwitch: true };
}

export function noteModelMismatchOnAppend(
  ctx: AppContext,
  input: {
    row: SessionRow;
    runEpoch: number;
    store: OarStreamStore;
    payload: Record<string, unknown>;
  },
): { handledByAutomaticSwitch: boolean } {
  if (input.row.kind !== 'worker' || input.row.machineId === null) {
    return { handledByAutomaticSwitch: false };
  }
  const vendor = accountVendorOfHarnessRuntime(input.row.runtime);
  if (vendor === null || !isModelConfirmationMismatchError(input.payload)) {
    return { handledByAutomaticSwitch: false };
  }
  const machineRow = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, input.row.machineId), eq(machine.teamId, input.row.teamId)))
    .get();
  const caps = parseStoredCapabilities(machineRow?.capabilities);
  const fromAccountId = resolveSessionFromAccountId(input.store, input.row.id, caps, vendor);
  const model = input.store.readSessionMetadata(input.row.id)?.model;
  if (fromAccountId) {
    markAccountModelIneligible({
      machineId: input.row.machineId,
      vendor,
      accountId: fromAccountId,
      model,
    });
  }
  if (!isTeamAutomaticAccountSwitchingEnabled(ctx, input.row.teamId)) {
    return { handledByAutomaticSwitch: false };
  }
  const key = pendingSwitchKey(input.row.id, input.runEpoch);
  if (pendingAutomaticSwitches.has(key)) {
    return { handledByAutomaticSwitch: true };
  }
  if (
    !hasOtherAccountFor(input.store, input.row.id, caps, vendor, fromAccountId, input.row.machineId)
  ) {
    return { handledByAutomaticSwitch: false };
  }
  pendingAutomaticSwitches.set(key, {
    sessionId: input.row.id,
    runEpoch: input.runEpoch,
    teamId: input.row.teamId,
    machineId: input.row.machineId,
    vendor,
    fromAccountId,
    baselineManualSelectionSeq: currentManualSelectionSeq(
      input.row.teamId,
      input.row.machineId,
      vendor,
    ),
    baselineSettingDisableSeq: currentSettingDisableSeq(input.row.teamId),
    resetsAt: null,
    errorPayload: input.payload,
    failoverKind: 'model_mismatch',
  });
  publishTeamAccountSwitchEvent(ctx, {
    teamId: input.row.teamId,
    machineId: input.row.machineId,
    vendor,
    fromAccountId,
    state: 'switching',
    automatic: true,
    sessionIds: [input.row.id],
  });
  ctx.hub.publish(input.row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  return { handledByAutomaticSwitch: true };
}

/**
 * Settles a pending (or direct `status === 'rate_limited'`) automatic account switch at the
 * turn-end boundary (`/api/machine/oar/sessions/:id/status`). Returns `null` when no automatic
 * switch applies to this turn.
 */
export async function settleAutomaticAccountSwitchOnTurnEnd(
  ctx: AppContext,
  input: {
    row: SessionRow;
    runEpoch: number;
    reportedStatus: SessionRow['status'];
    runtimeSessionId?: string;
    store: OarStreamStore;
    dispatchDeps: OarWorkerDispatchDeps;
    quotaDeps: QuotaWaitDeps;
    recordFailure: (row: SessionRow, payload: Record<string, unknown>) => void;
  },
): Promise<{ kind: 'switched' | 'parked_rate_limited'; session: SessionRow } | null> {
  if (input.row.kind !== 'worker') return null;
  if (input.reportedStatus === 'warm_idle') {
    const key = pendingSwitchKey(input.row.id, input.runEpoch);
    if (!pendingAutomaticSwitches.has(key)) {
      confirmPendingAccountSwitchNotice(ctx, input.row.id, input.runEpoch);
    }
    return null;
  }
  if (
    input.reportedStatus !== 'failed' &&
    input.reportedStatus !== 'rate_limited' &&
    input.reportedStatus !== 'completed' &&
    input.reportedStatus !== 'disposed'
  ) {
    return null;
  }

  const key = pendingSwitchKey(input.row.id, input.runEpoch);
  let pending = pendingAutomaticSwitches.get(key);
  pendingAutomaticSwitches.delete(key);
  const priorPendingNotice = takePendingConfirmedAccountSwitchNotice(
    ctx,
    input.row.id,
    input.runEpoch,
  );

  if (pending === undefined) {
    if (input.reportedStatus === 'completed' && priorPendingNotice !== undefined) {
      emitConfirmedAccountSwitchNotice(ctx, priorPendingNotice);
    }
    if (
      (input.reportedStatus !== 'rate_limited' && input.reportedStatus !== 'failed') ||
      input.row.machineId === null ||
      !isTeamAutomaticAccountSwitchingEnabled(ctx, input.row.teamId)
    ) {
      return null;
    }
    let failedPayload: Record<string, unknown> = {};
    let failedKind: 'quota' | 'model_mismatch' = 'quota';
    const recs = input.store.readAll(input.row.id);
    const findMatchingError = (epochOnly: boolean): boolean => {
      for (let i = recs.length - 1; i >= 0; i -= 1) {
        const rec = recs[i];
        if (epochOnly && rec?.runEpoch !== input.runEpoch) continue;
        if (rec?.kind !== 'error' || !rec.payload || typeof rec.payload !== 'object') continue;
        const p = rec.payload as Record<string, unknown>;
        if (isModelConfirmationMismatchError(p)) {
          failedPayload = p;
          failedKind = 'model_mismatch';
          return true;
        }
        if (isQuotaOrRateLimitError(p)) {
          failedPayload = p;
          failedKind = 'quota';
          return true;
        }
      }
      return false;
    };
    const matched = findMatchingError(true) || findMatchingError(false);
    if (input.reportedStatus === 'failed' && !matched) return null;
    const vendor = accountVendorOfHarnessRuntime(input.row.runtime);
    if (vendor === null) return null;
    const machineRow = ctx.db
      .select()
      .from(machine)
      .where(and(eq(machine.id, input.row.machineId), eq(machine.teamId, input.row.teamId)))
      .get();
    const caps = parseStoredCapabilities(machineRow?.capabilities);
    const fromAccountId = resolveSessionFromAccountId(input.store, input.row.id, caps, vendor);
    if (
      !hasOtherAccountFor(
        input.store,
        input.row.id,
        caps,
        vendor,
        fromAccountId,
        input.row.machineId,
      )
    )
      return null;
    pending = {
      sessionId: input.row.id,
      runEpoch: input.runEpoch,
      teamId: input.row.teamId,
      machineId: input.row.machineId,
      vendor,
      fromAccountId,
      baselineManualSelectionSeq: currentManualSelectionSeq(
        input.row.teamId,
        input.row.machineId,
        vendor,
      ),
      baselineSettingDisableSeq: currentSettingDisableSeq(input.row.teamId),
      resetsAt:
        Object.keys(failedPayload).length > 0 ? quotaHoldResetAt(failedPayload, nowMs()) : null,
      errorPayload:
        Object.keys(failedPayload).length > 0
          ? failedPayload
          : { failure: 'rate_limited', reason: 'rate limited' },
      failoverKind: failedKind,
    };
  }

  let currentRow = input.row;
  if (
    input.runtimeSessionId !== undefined &&
    input.runtimeSessionId !== currentRow.runtimeSessionId
  ) {
    ctx.db
      .update(session)
      .set({ runtimeSessionId: input.runtimeSessionId, updatedAt: nowMs() })
      .where(eq(session.id, currentRow.id))
      .run();
    currentRow = { ...currentRow, runtimeSessionId: input.runtimeSessionId };
  }

  const { vendor, fromAccountId, machineId, teamId } = pending;
  const machineRow: MachineRow | undefined = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  const caps = parseStoredCapabilities(machineRow?.capabilities);
  const meta = input.store.readSessionMetadata(currentRow.id);
  const records = input.store.readAll(currentRow.id);
  const quotaScope = { vendor, model: typeof meta?.model === 'string' ? meta.model : undefined };

  // Readings renewed while this switch waits must not be written back from an older copy.
  const storedMachine = () => {
    const row = ctx.db
      .select()
      .from(machine)
      .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .get();
    return row === undefined ? null : { row, caps: parseStoredCapabilities(row.capabilities) };
  };

  const abortOrBlock = async (
    state: 'aborted' | 'blocked',
    reason: AccountSwitchReason,
  ): Promise<{ kind: 'parked_rate_limited'; session: SessionRow }> => {
    const stored = storedMachine();
    if (reason !== 'non-subscription' && fromAccountId !== '' && stored !== null) {
      retireRunnerAccountOnQuota(ctx, {
        machineRow: stored.row,
        caps: stored.caps,
        vendor,
        fromAccountId,
        nextAccount: null,
        model: quotaScope.model,
        resetsAt: pending.resetsAt,
        now: nowMs(),
      });
    }
    try {
      await appendAccountSwitchStreamRecord(input.store, currentRow.id, input.runEpoch, {
        event: ACCOUNT_SWITCH_EVENT,
        state,
        vendor,
        fromAccountId,
        automatic: true,
        reason,
      });
    } catch (err) {
      ctx.logger?.warn({ err, sessionId: currentRow.id }, 'failed to append account_switch record');
    }
    publishTeamAccountSwitchEvent(ctx, {
      teamId,
      machineId,
      vendor,
      fromAccountId,
      state,
      automatic: true,
      sessionIds: [currentRow.id],
      reason,
    });
    const parked = parkSessionAsQuotaRateLimited({
      ctx,
      quotaDeps: input.quotaDeps,
      row: currentRow,
      resetsAt: pending.resetsAt,
      errorPayload: pending.errorPayload,
      recordFailure: input.recordFailure,
    });
    return { kind: 'parked_rate_limited', session: parked };
  };

  // 1. Abort if the owner disabled automatic switching meanwhile.
  if (
    !isTeamAutomaticAccountSwitchingEnabled(ctx, teamId) ||
    currentSettingDisableSeq(teamId) > pending.baselineSettingDisableSeq
  ) {
    return abortOrBlock('aborted', 'setting-disabled');
  }

  // 2. Abort if the owner manually changed the active account selection meanwhile.
  if (currentManualSelectionSeq(teamId, machineId, vendor) > pending.baselineManualSelectionSeq) {
    return abortOrBlock('aborted', 'owner-changed-selection');
  }

  // 3. Refuse when session uses a non-subscription credential or its history cannot move.
  const eligibility = evaluateSessionAccountSwitchEligibility(ctx, {
    row: currentRow,
    vendor,
    fromAccountId,
    capabilities: caps,
    meta,
    records,
  });
  if (!eligibility.ok) {
    return abortOrBlock('blocked', eligibility.reason);
  }

  if (!machineRow || !ctx.machineHub.isConnected(machineRow.id)) {
    return abortOrBlock('blocked', 'no-account');
  }

  const now = nowMs();
  const turnKey = currentRow.id;
  const turnAttempt = recordTurnAccountFailure(turnKey, fromAccountId);
  const isModelMismatch = pending.failoverKind === 'model_mismatch';
  const breaker = isModelMismatch
    ? { tripped: false, openUntil: null }
    : recordVendorRateLimitFailure({
        teamId,
        vendor,
        model: quotaScope.model,
        accountId: fromAccountId,
        errorPayload: pending.errorPayload,
        now,
      });
  if (turnAttempt.capReached || breaker.tripped) {
    return abortOrBlock('blocked', 'no-account');
  }
  const vendorAccounts = caps?.accounts?.[vendor];
  // Other tasks use these accounts too: the choice stands once the chosen account's reading is new.
  const chooseNext = () =>
    resolveNextRunnerVendorAccount(
      storedMachine()?.caps?.accounts?.[vendor],
      fromAccountId,
      nowMs(),
      quotaScope,
      {
        role: 'worker',
        machineId: machineRow.id,
        excludeAccountIds: turnAttempt.triedAccountIds,
        inFlightByAccountId: collectSharedInFlightByAccountId(ctx.db, input.store, {
          teamId,
          machineId: machineRow.id,
          runtime: currentRow.runtime as HarnessRuntime,
          vendor,
          now: nowMs(),
        }),
      },
    );
  const reserve = (accountId: string) =>
    acquireAccountDispatchReservation({
      teamId,
      machineId: machineRow.id,
      vendor,
      accountId,
      now: nowMs(),
      ttlMs: 2 * HANDOFF_SUMMARIZE_TIMEOUT_MS,
    });
  const readingOf = renewAccountReadings(ctx, {
    teamId,
    machineId: machineRow.id,
    vendor,
    accountIds: (vendorAccounts?.accounts ?? [])
      .filter((entry) => !entry.paused && entry.state === 'signed-in')
      .map((entry) => entry.id)
      .filter((id) => !turnAttempt.triedAccountIds.has(id)),
  });
  const readAgain = new Set<string>();
  let candidateAccount = chooseNext();
  let releaseReservation = () => {};
  while (candidateAccount !== null) {
    releaseReservation = reserve(candidateAccount.id);
    if (readAgain.has(candidateAccount.id)) break;
    readAgain.add(candidateAccount.id);
    await readingOf(candidateAccount.id);
    releaseReservation();
    candidateAccount = chooseNext();
  }

  if (candidateAccount === null) {
    return abortOrBlock('blocked', 'no-account');
  }
  const validated = revalidateSwitchDestination({
    db: ctx.db,
    machineId: machineRow.id,
    vendor,
    accountId: candidateAccount.id,
    now,
    scope: quotaScope,
    isAutomaticSwitchingEnabled: isTeamAutomaticAccountSwitchingEnabled(ctx, teamId),
    baselineSettingDisableSeq: pending.baselineSettingDisableSeq,
    currentSettingDisableSeq: currentSettingDisableSeq(teamId),
    baselineManualSelectionSeq: pending.baselineManualSelectionSeq,
    currentManualSelectionSeq: currentManualSelectionSeq(teamId, machineId, vendor),
  });
  if (!validated.ok) {
    releaseReservation();
    if (validated.reason === 'setting-disabled' || validated.reason === 'owner-changed-selection') {
      return abortOrBlock('aborted', validated.reason);
    }
    return abortOrBlock('blocked', 'no-account');
  }
  const nextAccount = validated.account;
  recordTurnAccountSwitchCommit(turnKey, nextAccount.id);

  if (!isModelMismatch) {
    const stored = storedMachine();
    retireRunnerAccountOnQuota(ctx, {
      machineRow: stored?.row ?? machineRow,
      caps: stored?.caps ?? caps,
      vendor,
      fromAccountId,
      nextAccount,
      model: quotaScope.model,
      resetsAt: pending.resetsAt,
      now,
    });
  }

  // 6. Restart and resume the rate-limited session (plus any idle/parked sibling sessions on fromAccountId).
  let primarySummary: string | undefined;
  const restartSessionOnNewAccount = async (
    targetRow: SessionRow,
    settledEpoch: number,
  ): Promise<SessionRow | null> => {
    const priorMeta = input.store.readSessionMetadata(targetRow.id);
    const projectId = sessionProjectId(ctx, targetRow, priorMeta);
    const handoff = await buildWorkerHandoffContinuationBrief(
      {
        db: ctx.db,
        store: input.store,
        teamId,
        logger: ctx.logger,
        summarize: handoffSummarizerOf(ctx),
      },
      {
        sessionId: targetRow.id,
        runtime: targetRow.runtime,
        targetAccountId: nextAccount.id,
        reason: 'rate_limited',
      },
    );
    const continuationPrompt = handoff.brief;
    if (targetRow.id === currentRow.id && primarySummary === undefined)
      primarySummary = handoff.brief;
    const nextEpoch = settledEpoch + 1;

    const fromLabel =
      priorPendingNotice?.fromLabel ??
      vendorAccounts?.accounts.find((a) => a.id === fromAccountId)?.label ??
      fromAccountId;
    const toLabel = nextAccount.label || nextAccount.id;
    const machineName = machineRowDisplayName(machineRow);
    const limitReason =
      typeof pending.errorPayload.reason === 'string' && pending.errorPayload.reason.trim() !== ''
        ? pending.errorPayload.reason.trim().slice(0, 300)
        : typeof pending.errorPayload.message === 'string' &&
            pending.errorPayload.message.trim() !== ''
          ? pending.errorPayload.message.trim().slice(0, 300)
          : undefined;
    const summaryText = handoff.brief.trim().slice(0, 8000);

    await appendAccountSwitchStreamRecord(input.store, targetRow.id, settledEpoch, {
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor,
      fromAccountId,
      toAccountId: nextAccount.id,
      ...(fromLabel ? { fromLabel } : {}),
      ...(toLabel ? { toLabel } : {}),
      ...(machineName ? { machineName } : {}),
      ...(summaryText ? { summary: summaryText } : {}),
      ...(quotaScope.model !== undefined ? { limitedModel: quotaScope.model } : {}),
      ...(limitReason !== undefined ? { limitReason } : {}),
      automatic: true,
    });

    const updatedAt = nowMs();
    const committed = ctx.db.transaction(
      () => {
        const claimed = writeSessionStatus(ctx.db, {
          sessionId: targetRow.id,
          status: 'opening',
          expectedRunEpoch: settledEpoch,
          excludedFromStatuses: ['disposed', 'stopping'],
          closedAt: null,
          updatedAt,
          extra: { runEpoch: nextEpoch },
        });
        if (claimed !== 1) return null;
        const epochRestart = resolveFollowupEpochRestartInTransaction(input.dispatchDeps, {
          sessionId: targetRow.id,
          fromEpoch: settledEpoch,
          nextEpoch,
        });
        const composedPrompt = composeHandoffPromptWithOrigin(
          continuationPrompt,
          epochRestart,
          'verbatim',
        );
        const workerEventPlan = buildOarWorkerEventPlan(input.dispatchDeps, {
          sessionId: targetRow.id,
          runtime: targetRow.runtime,
          runEpoch: nextEpoch,
          clientMessageId:
            epochRestart?.clientMessageId ?? `oar-autoswitch-${targetRow.id}-${nextEpoch}`,
          prompt: composedPrompt.prompt,
          promptOrigin: composedPrompt.promptOrigin,
          projectId,
          runner: machineRow,
          ...(typeof priorMeta?.model === 'string' ? { model: priorMeta.model } : {}),
          accountId: nextAccount.id,
          ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
        });
        return { epochRestart, workerEventPlan };
      },
      { behavior: 'immediate' },
    );
    if (committed === null) return null;
    emitFollowupEpochRestartUserEcho(input.dispatchDeps, {
      sessionId: targetRow.id,
      runEpoch: settledEpoch,
      restart: committed.epochRestart,
    });
    committed.workerEventPlan.recordMetadata();

    // Update active accountId; initial task goal prompt is preserved by recordDispatchMetadata.
    const latestMeta = input.store.readSessionMetadata(targetRow.id);
    if (latestMeta !== null && latestMeta.accountId !== nextAccount.id) {
      input.store.writeSessionMetadata(targetRow.id, {
        ...latestMeta,
        accountId: nextAccount.id,
      });
    }

    ctx.machineHub.sendToMachine(machineRow.id, committed.workerEventPlan.event);
    return (
      ctx.db.select().from(session).where(eq(session.id, targetRow.id)).get() ?? {
        ...targetRow,
        status: 'opening',
        runEpoch: nextEpoch,
        closedAt: null,
        updatedAt,
      }
    );
  };

  const restartedPrimary = await restartSessionOnNewAccount(currentRow, input.runEpoch).finally(
    releaseReservation,
  );
  if (restartedPrimary === null) return null;
  ctx.hub.publish(teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  const movedSessionIds: string[] = [restartedPrimary.id];

  // Also restart-and-resume other settled (`warm_idle` / `rate_limited`) sessions on this runner+vendor+fromAccountId.
  const siblingRows = ctx.db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.machineId, machineRow.id),
        eq(session.kind, 'worker'),
        eq(session.runtime, vendor as SessionRow['runtime']),
        inArray(session.status, ['warm_idle', 'rate_limited']),
      ),
    )
    .all();

  const heldEntry = parseStoredCapabilities(
    ctx.db
      .select({ capabilities: machine.capabilities })
      .from(machine)
      .where(eq(machine.id, machineRow.id))
      .get()?.capabilities,
  )?.accounts?.[vendor]?.accounts.find((entry) => entry.id === fromAccountId);

  for (const sibling of siblingRows) {
    if (sibling.id === currentRow.id) continue;
    const siblingFrom = resolveSessionFromAccountId(input.store, sibling.id, caps, vendor);
    if (siblingFrom !== fromAccountId) continue;
    const siblingMeta = input.store.readSessionMetadata(sibling.id);
    if (
      heldEntry !== undefined &&
      isRunnerVendorAccountUsable(heldEntry, now, { vendor, model: siblingMeta?.model })
    ) {
      continue;
    }
    const siblingRecords = input.store.readAll(sibling.id);
    const siblingElig = evaluateSessionAccountSwitchEligibility(ctx, {
      row: sibling,
      vendor,
      fromAccountId,
      capabilities: caps,
      meta: siblingMeta,
      records: siblingRecords,
    });
    if (!siblingElig.ok) continue;
    if (sibling.status === 'warm_idle') {
      input.store.writeSessionMetadata(sibling.id, {
        ...(siblingMeta ?? {}),
        pendingAccountSwitchEpoch: sibling.runEpoch,
        pendingAccountSwitchToId: nextAccount.id,
      });
      continue;
    }
    if (sibling.status === 'rate_limited') {
      try {
        releaseOarQuotaWaitForHandoff(input.quotaDeps, sibling.id);
      } catch (err) {
        ctx.logger?.warn(
          { err, sessionId: sibling.id },
          'failed to release quota wait during account switch handoff',
        );
      }
    }
    const movedSibling = await restartSessionOnNewAccount(sibling, sibling.runEpoch);
    if (movedSibling !== null) movedSessionIds.push(movedSibling.id);
  }

  const fromLabel =
    priorPendingNotice?.fromLabel ??
    vendorAccounts?.accounts.find((a) => a.id === fromAccountId)?.label ??
    fromAccountId;
  const originFromAccountId = priorPendingNotice?.fromAccountId ?? fromAccountId;
  const toLabel = nextAccount.label || nextAccount.id;
  const limitReason =
    typeof pending.errorPayload.reason === 'string' && pending.errorPayload.reason.trim() !== ''
      ? pending.errorPayload.reason.trim().slice(0, 300)
      : typeof pending.errorPayload.message === 'string' &&
          pending.errorPayload.message.trim() !== ''
        ? pending.errorPayload.message.trim().slice(0, 300)
        : undefined;

  registerPendingConfirmedAccountSwitchNotice(ctx, restartedPrimary.id, restartedPrimary.runEpoch, {
    teamId,
    machineId: machineRow.id,
    machineName: machineRowDisplayName(machineRow),
    vendor,
    fromAccountId: originFromAccountId,
    fromLabel,
    toAccountId: nextAccount.id,
    toLabel,
    movedSessionIds,
    machineRow,
    nextAccount,
    ...(primarySummary !== undefined ? { summary: primarySummary } : {}),
    ...(quotaScope.model !== undefined ? { limitedModel: quotaScope.model } : {}),
    ...(limitReason !== undefined ? { limitReason } : {}),
  });

  return { kind: 'switched', session: restartedPrimary };
}
