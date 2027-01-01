import { isWorkspaceTaskRole } from '@cairn/oar-runtime';
import {
  ACCOUNT_SWITCH_EVENT,
  accountVendorOfHarnessRuntime,
  CLIENT_ERROR_CODES,
  type InputOrigin,
  isNonEndedOarSessionStatus,
  isRunnerVendorAccountQuotaBlocked,
  parseStoredCapabilities,
  WAITING_HOLD_OAR_STATUSES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, session, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import { writeSessionStatus } from './session-writers.js';
import { isSupersededWorkerSession } from './superseded-session.js';

import {
  buildOarWorkerEvent,
  buildOarWorkerEventPlan,
  runnerRef,
  sessionWorkspaceOnRunner,
} from './worker-dispatch-event-plan.js';
import {
  emitFollowupEpochRestartUserEcho,
  epochEndedAtTurnBoundary,
  epochHasRecords,
  listPendingFollowupsForSession,
  markProvenResumingFollowupsDelivered,
  resolveFollowupEpochRestartInTransaction,
  retargetFollowupsForEpochRestart,
  shipSpecForClientMessage,
  updateFollowup,
} from './worker-dispatch-followup-store.js';
import { pickedWorkerModel, workerRunModel } from './worker-dispatch-routing.js';
import {
  type FullMachineRow,
  runnerDispatchAccountEligibility,
  type SessionRow,
  sessionRow,
  tryWorkerDispatchRunner,
} from './worker-dispatch-runner-selection.js';

const lastRunnerBootId = new Map<string, string>();

export interface PresenceReconcileResult {
  interrupted: Array<{
    sessionId: string;
    fromStatus: string;
    status: 'completed' | 'interrupted';
  }>;
  unparked: string[];
  actions: Array<
    | {
        type: 'close';
        sessionId: string;
        runEpoch: number;
        reason: 'session_closed' | 'stale_run_epoch' | 'stopping' | 'foreign' | 'duplicate';
      }
    | { type: 'accept_terminal'; sessionId: string; runEpoch: number }
  >;
}

function noteLossAndMaybeInterrupt(
  db: Db,
  row: SessionRow,
  now: number,
  options: { hadEpochProgress?: boolean } = {},
): 'redispatch' | 'interrupted' {
  const baseLoss = options.hadEpochProgress ? 0 : (row.dispatchLossCount ?? 0);
  const nextLoss = baseLoss + 1;
  if (nextLoss >= 2) {
    writeSessionStatus(db, {
      sessionId: row.id,
      status: 'interrupted',
      closedAt: row.closedAt ?? now,
      updatedAt: now,
      extra: { dispatchLossCount: nextLoss },
    });
    return 'interrupted';
  }
  db.update(session)
    .set({ dispatchLossCount: nextLoss, updatedAt: now })
    .where(eq(session.id, row.id))
    .run();
  return 'redispatch';
}

export function reconcileOarWorkerPresence(
  deps: OarWorkerDispatchDeps,
  input: {
    machineId: string;
    bootId?: string;
    held?: Array<{ sessionId: string; runEpoch: number; phase: string; terminal?: boolean }>;
  },
): PresenceReconcileResult {
  const actions: PresenceReconcileResult['actions'] = [];
  const machineId = input.machineId;
  const held = input.held ?? [];
  const heldBySession = new Map<string, { runEpoch: number; phase: string; terminal?: boolean }>();
  for (const h of held) heldBySession.set(h.sessionId, h);

  const bootChanged =
    input.bootId !== undefined && lastRunnerBootId.get(machineId) !== input.bootId;
  if (input.bootId !== undefined) lastRunnerBootId.set(machineId, input.bootId);

  for (const h of held) {
    if (!h.terminal) continue;
    const row = deps.db.select().from(session).where(eq(session.id, h.sessionId)).get();
    if (!row || row.machineId !== machineId) {
      actions.push({
        type: 'close',
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        reason: 'foreign',
      });
      continue;
    }
    if (row.runEpoch !== h.runEpoch) {
      actions.push({
        type: 'close',
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        reason: CLIENT_ERROR_CODES.staleRunEpoch,
      });
      continue;
    }
    if (
      row.status === 'completed' ||
      row.status === 'failed' ||
      row.status === 'disposed' ||
      row.status === 'interrupted'
    ) {
      actions.push({
        type: 'close',
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        reason: CLIENT_ERROR_CODES.sessionClosed,
      });
      continue;
    }

    try {
      void deps.store.updateSessionStatus({ sessionId: row.id, status: 'failed' });
    } catch (err) {
      deps.logger?.warn(
        { err, sessionId: row.id },
        'failed to update session status while reconciling held runner session',
      );
    }
    actions.push({
      type: 'close',
      sessionId: h.sessionId,
      runEpoch: h.runEpoch,
      reason: CLIENT_ERROR_CODES.sessionClosed,
    });
  }

  const rows = deps.db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, deps.teamId),
        eq(session.kind, 'worker'),
        eq(session.machineId, machineId),
      ),
    )
    .all();
  const now = nowMs();
  const finishedTurns = new Map<string, 'completed' | 'failed'>();
  const statusBefore = new Map(rows.map((row) => [row.id, row.status]));
  for (const row of rows) {
    if (!isNonEndedOarSessionStatus(row.status)) continue;
    const heldInfo = heldBySession.get(row.id);
    if (heldInfo && heldInfo.runEpoch === row.runEpoch) {
      if (row.status === 'opening' && heldInfo.phase === 'opening') {
        deps.db
          .update(session)
          .set({ updatedAt: now })
          .where(and(eq(session.id, row.id), eq(session.status, 'opening')))
          .run();
      }
      if (row.status === 'parked_offline') {
        const restoredStatus =
          heldInfo.phase === 'opening'
            ? 'opening'
            : heldInfo.phase === 'warm_idle'
              ? 'warm_idle'
              : 'active';
        writeSessionStatus(deps.db, {
          sessionId: row.id,
          status: restoredStatus,
          expectedRunEpoch: row.runEpoch,
          allowedFromStatuses: ['parked_offline'],
          updatedAt: now,
        });
      }
      if (row.status === 'stopping') {
        actions.push({
          type: 'close',
          sessionId: row.id,
          runEpoch: row.runEpoch,
          reason: 'stopping',
        });
      }
      continue;
    }
    if (heldInfo && heldInfo.runEpoch !== row.runEpoch) {
      actions.push({
        type: 'close',
        sessionId: row.id,
        runEpoch: heldInfo.runEpoch,
        reason: CLIENT_ERROR_CODES.staleRunEpoch,
      });
    }

    if (row.status === 'stopping') {
      actions.push({
        type: 'close',
        sessionId: row.id,
        runEpoch: row.runEpoch,
        reason: 'stopping',
      });
      continue;
    }
    if ((WAITING_HOLD_OAR_STATUSES as readonly string[]).includes(row.status)) {
      continue;
    }
    if (row.status === 'needs_attention' || row.status === 'interrupted') continue;

    const lost = bootChanged || !heldInfo;
    if (!lost) continue;

    const pendingFollowups = listPendingFollowupsForSession(deps.db, row.id).filter(
      (f) => f.targetEpoch === row.runEpoch,
    );

    if (row.status === 'warm_idle') {
      writeSessionStatus(deps.db, {
        sessionId: row.id,
        status: 'disposed',
        expectedRunEpoch: row.runEpoch,
        closedAt: row.closedAt ?? now,
        updatedAt: now,
      });
      for (const f of pendingFollowups) {
        if (f.state === 'resuming' && epochHasRecords(deps.store, row.id, row.runEpoch)) {
          updateFollowup(deps.db, f.id, { state: 'delivered', userRecordEmitted: 1 });
        } else {
          updateFollowup(deps.db, f.id, { state: 'queued_offline', targetEpoch: null });
        }
      }
      continue;
    }

    if (row.status === 'opening') {
      const meta = deps.store.readSessionMetadata(row.id);
      markProvenResumingFollowupsDelivered(deps, row.id, row.runEpoch);
      const openingFollowups = listPendingFollowupsForSession(deps.db, row.id).filter(
        (f) => f.targetEpoch === row.runEpoch,
      );
      const resuming = openingFollowups.find((f) => f.state === 'resuming');
      const promptText =
        resuming?.text ??
        (typeof meta?.prompt === 'string' && meta.prompt.trim() !== '' ? meta.prompt : undefined);
      if (!promptText) {
        writeSessionStatus(deps.db, {
          sessionId: row.id,
          status: 'interrupted',
          expectedRunEpoch: row.runEpoch,
          closedAt: row.closedAt ?? now,
          updatedAt: now,
        });
        for (const f of openingFollowups) {
          updateFollowup(deps.db, f.id, { state: 'queued_offline', targetEpoch: null });
        }
        continue;
      }
      const pendingShip =
        resuming === undefined
          ? undefined
          : shipSpecForClientMessage(meta, resuming.clientMessageId);
      const event = buildOarWorkerEvent(deps, {
        sessionId: row.id,
        runtime: row.runtime,
        runEpoch: row.runEpoch,
        clientMessageId:
          resuming?.clientMessageId ??
          row.dispatchClientMessageId ??
          `${row.id}:resend:${row.runEpoch}`,
        prompt: promptText,
        projectId: meta?.projectId ?? null,
        runner: runnerRef(deps.db, machineId),
        ...(meta?.model !== undefined ? { model: meta.model } : {}),
        ...(meta?.accountId !== undefined ? { accountId: meta.accountId } : {}),
        ...(pendingShip !== undefined ? { ship: pendingShip } : {}),
      });
      if (deps.machineHub.isConnected(machineId)) deps.machineHub.sendToMachine(machineId, event);
      continue;
    }

    if (row.status === 'active' || row.status === 'parked_offline') {
      const meta = deps.store.readSessionMetadata(row.id);
      const nextEpoch = row.runEpoch + 1;
      const boundaryOutcome = epochEndedAtTurnBoundary(deps.store, row.id, row.runEpoch);
      if (boundaryOutcome !== null) {
        finishedTurns.set(row.id, boundaryOutcome);
        deps.db.transaction(
          () => {
            const closed = writeSessionStatus(deps.db, {
              sessionId: row.id,
              status: boundaryOutcome === 'completed' ? 'completed' : 'interrupted',
              expectedRunEpoch: row.runEpoch,
              closedAt: row.closedAt ?? now,
              updatedAt: now,
            });
            if (closed !== 1) return;
            retargetFollowupsForEpochRestart(deps.db, {
              sessionId: row.id,
              fromEpoch: row.runEpoch,
              nextEpoch,
            });
          },
          { behavior: 'immediate' },
        );
        continue;
      }
      const committed = deps.db.transaction(
        () => {
          markProvenResumingFollowupsDelivered(deps, row.id, row.runEpoch);
          const hadEpochProgress = epochHasRecords(deps.store, row.id, row.runEpoch);
          const decision = noteLossAndMaybeInterrupt(deps.db, row, now, { hadEpochProgress });
          if (
            decision === 'interrupted' ||
            meta === null ||
            typeof meta.prompt !== 'string' ||
            meta.prompt.trim() === ''
          ) {
            if (decision !== 'interrupted') {
              writeSessionStatus(deps.db, {
                sessionId: row.id,
                status: 'interrupted',
                expectedRunEpoch: row.runEpoch,
                closedAt: row.closedAt ?? now,
                updatedAt: now,
              });
            }
            retargetFollowupsForEpochRestart(deps.db, {
              sessionId: row.id,
              fromEpoch: row.runEpoch,
              nextEpoch,
            });
            return undefined;
          }
          const claimed = writeSessionStatus(deps.db, {
            sessionId: row.id,
            status: 'opening',
            expectedRunEpoch: row.runEpoch,
            closedAt: null,
            updatedAt: now,
            extra: { runEpoch: nextEpoch, machineId },
          });
          if (claimed !== 1) return undefined;
          const restartFollowup = resolveFollowupEpochRestartInTransaction(deps, {
            sessionId: row.id,
            fromEpoch: row.runEpoch,
            nextEpoch,
          });
          const restartClientMessageId =
            restartFollowup?.clientMessageId ??
            row.dispatchClientMessageId ??
            `${row.id}:redispatch:${nextEpoch}`;
          const pendingShipSpec = shipSpecForClientMessage(meta, restartClientMessageId);
          const restartPlan = buildOarWorkerEventPlan(deps, {
            sessionId: row.id,
            runtime: row.runtime,
            runEpoch: nextEpoch,
            clientMessageId: restartClientMessageId,
            prompt: restartFollowup?.prompt ?? meta.prompt,
            projectId: meta.projectId ?? null,
            runner: runnerRef(deps.db, machineId),
            ...(meta.model !== undefined ? { model: meta.model } : {}),
            ...(meta.accountId !== undefined ? { accountId: meta.accountId } : {}),
            ...(pendingShipSpec !== undefined ? { ship: pendingShipSpec } : {}),
            resumesTurn: true,
          });
          return { restartFollowup, restartPlan };
        },
        { behavior: 'immediate' },
      );
      if (committed !== undefined) {
        emitFollowupEpochRestartUserEcho(deps, {
          sessionId: row.id,
          runEpoch: row.runEpoch,
          restart: committed.restartFollowup,
        });
        committed.restartPlan.recordMetadata();
        if (deps.machineHub.isConnected(machineId)) {
          deps.machineHub.sendToMachine(machineId, committed.restartPlan.event);
        }
      }
    }
  }

  const interrupted = rows.flatMap((row) => {
    const fromStatus = statusBefore.get(row.id);
    if (fromStatus === undefined || fromStatus === 'interrupted') return [];
    const current = deps.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, row.id))
      .get();
    return current?.status === 'interrupted' ||
      (current?.status === 'completed' && finishedTurns.get(row.id) === 'completed')
      ? [
          {
            sessionId: row.id,
            fromStatus,
            status: current.status,
          },
        ]
      : [];
  });
  const unparked = rows.flatMap((row) => {
    if (statusBefore.get(row.id) !== 'parked_offline') return [];
    const current = deps.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, row.id))
      .get();
    return current !== undefined && current.status !== 'parked_offline' ? [row.id] : [];
  });
  return { actions, interrupted, unparked };
}

export type QuotaParkedResumeResult =
  | { readonly kind: 'resumed'; readonly runEpoch: number }
  | { readonly kind: 'still_limited'; readonly retryAt: number | null }
  | { readonly kind: 'offline' }
  | { readonly kind: 'not_resumable' };

export async function resumeQuotaParkedWorker(
  deps: OarWorkerDispatchDeps,
  input: {
    sessionId: string;
    prompt: string;
    promptOrigin: InputOrigin;
    clientMessageId: string;
    now?: number | undefined;
    liveProbedOnly?: boolean | undefined;
  },
): Promise<QuotaParkedResumeResult> {
  const row = sessionRow(deps.db, input.sessionId);
  if (
    row === undefined ||
    row.teamId !== deps.teamId ||
    !isWorkspaceTaskRole(row.kind) ||
    row.status === 'stopping' ||
    row.status === 'completed' ||
    row.status === 'failed' ||
    row.status === 'disposed' ||
    row.status === 'interrupted' ||
    isSupersededWorkerSession(deps.db, row.id)
  ) {
    return { kind: 'not_resumable' };
  }
  const now = input.now ?? nowMs();
  const runEpoch = row.runEpoch + 1;
  const priorMetadata = deps.store.readSessionMetadata(row.id);
  const linkedTodo = deps.db
    .select({
      id: todo.id,
      phase: todo.phase,
      projectId: todo.projectId,
      routeOverride: todo.routeOverride,
    })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const projectId = priorMetadata?.projectId ?? linkedTodo?.projectId ?? null;
  const pinnedMachineId = linkedTodo?.routeOverride?.machineId ?? null;
  const requiredCapabilities = linkedTodo?.routeOverride?.requiredCapabilities ?? null;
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
  const placesWorkspace = (runner: FullMachineRow) =>
    sessionWorkspaceOnRunner(deps, row, projectId, runner.id) !== 'unreachable';
  const effectiveVendor = accountVendorOfHarnessRuntime(effectiveRuntime);
  const hasLiveProbedQuota = (runner: FullMachineRow) =>
    effectiveVendor !== null && runner.capabilities?.accounts?.[effectiveVendor] !== undefined;
  let targetRunner: FullMachineRow | null = null;
  let sawRateLimited = false;
  let earliestLimitedUntil: number | null = null;
  let anyRunnerConnected = false;
  const recordLimited = (until: number | null) => {
    sawRateLimited = true;
    if (until !== null && Number.isFinite(until)) {
      earliestLimitedUntil =
        earliestLimitedUntil === null ? until : Math.min(earliestLimitedUntil, until);
    }
  };
  const tryPreferredRunner = (machineId: string) => {
    if (!deps.machineHub.isConnected(machineId)) return;
    anyRunnerConnected = true;
    try {
      const preferred = tryWorkerDispatchRunner(deps, machineId, {
        runtime: effectiveRuntime,
        model: effectiveModel,
        requiredCapabilities,
        placesWorkspace,
        now,
      });
      if (preferred.kind === 'selected') targetRunner = preferred.runner;
      else if (preferred.kind === 'rate_limited') recordLimited(preferred.limitedUntil);
    } catch {
      targetRunner = null;
    }
  };
  if (input.liveProbedOnly === true) {
    if (pinnedMachineId !== null && pinnedMachineId === row.machineId) {
      const pinnedRow = deps.db
        .select()
        .from(machine)
        .where(
          and(
            eq(machine.id, pinnedMachineId),
            eq(machine.teamId, deps.teamId),
            isNull(machine.retiredAt),
          ),
        )
        .get();
      if (pinnedRow === undefined || !hasLiveProbedQuota(pinnedRow)) {
        return { kind: 'not_resumable' };
      }
      tryPreferredRunner(pinnedMachineId);
    } else {
      try {
        const probeCandidate = tryWorkerDispatchRunner(deps, undefined, {
          runtime: effectiveRuntime,
          model: effectiveModel,
          requiredCapabilities,
          placesWorkspace: (runner) =>
            (runner.id !== row.machineId || hasLiveProbedQuota(runner)) && placesWorkspace(runner),
          now,
        });
        if (probeCandidate.kind === 'selected') {
          targetRunner = probeCandidate.runner;
          anyRunnerConnected = true;
        } else if (probeCandidate.kind === 'rate_limited') {
          anyRunnerConnected = true;
          recordLimited(probeCandidate.limitedUntil);
        }
      } catch {
        targetRunner = null;
      }
    }
  } else {
    let skippedCurrentForAutoDispatch = false;
    if (row.machineId !== null && deps.machineHub.isConnected(row.machineId)) {
      anyRunnerConnected = true;
      const currentRunner = deps.db
        .select({ acceptsAutoDispatch: machine.acceptsAutoDispatch })
        .from(machine)
        .where(and(eq(machine.id, row.machineId), eq(machine.teamId, deps.teamId)))
        .get();
      if (pinnedMachineId === row.machineId || currentRunner?.acceptsAutoDispatch !== false) {
        tryPreferredRunner(row.machineId);
      } else {
        skippedCurrentForAutoDispatch = true;
      }
    }
    if (targetRunner === null && (pinnedMachineId === null || pinnedMachineId !== row.machineId)) {
      try {
        const fallback = tryWorkerDispatchRunner(deps, undefined, {
          runtime: effectiveRuntime,
          model: effectiveModel,
          requiredCapabilities,
          placesWorkspace,
          now,
        });
        if (fallback.kind === 'selected') {
          targetRunner = fallback.runner;
          anyRunnerConnected = true;
        } else if (fallback.kind === 'rate_limited') {
          anyRunnerConnected = true;
          recordLimited(fallback.limitedUntil);
        }
      } catch {
        targetRunner = null;
      }
    }
    if (targetRunner === null && skippedCurrentForAutoDispatch && row.machineId !== null) {
      tryPreferredRunner(row.machineId);
    }
  }
  if (targetRunner === null) {
    if (sawRateLimited) {
      return { kind: 'still_limited', retryAt: earliestLimitedUntil };
    }
    if (!anyRunnerConnected) {
      return { kind: 'offline' };
    }
    return { kind: 'still_limited', retryAt: null };
  }
  const eligibility = runnerDispatchAccountEligibility(deps, targetRunner, {
    runtime: effectiveRuntime,
    model: effectiveModel,
    now,
  });
  const selectedAccountId = eligibility.kind === 'eligible' ? eligibility.accountId : undefined;
  const resolvePriorAccountId = (): string | undefined => {
    const fromMeta = priorMetadata?.accountId?.trim();
    if (fromMeta) return fromMeta;
    const records = deps.store.readAll(row.id);
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec?.kind !== 'lifecycle' || !rec.payload || typeof rec.payload !== 'object') continue;
      const p = rec.payload as Record<string, unknown>;
      if (p.event !== ACCOUNT_SWITCH_EVENT) continue;
      if (p.state === 'switched' && typeof p.toAccountId === 'string' && p.toAccountId.trim()) {
        return p.toAccountId.trim();
      }
      if (typeof p.fromAccountId === 'string' && p.fromAccountId.trim()) {
        return p.fromAccountId.trim();
      }
    }
    if (effectiveVendor !== null && row.machineId !== null) {
      const originRow = deps.db
        .select({ capabilities: machine.capabilities })
        .from(machine)
        .where(and(eq(machine.id, row.machineId), eq(machine.teamId, deps.teamId)))
        .get();
      const pool = parseStoredCapabilities(originRow?.capabilities)?.accounts?.[effectiveVendor];
      if (pool !== undefined) {
        const scope = { vendor: effectiveVendor, model: effectiveModel };
        const heldOther = pool.accounts.find(
          (entry) =>
            entry.id !== selectedAccountId &&
            (entry.state === 'limited' ||
              (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) ||
              (typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now) ||
              isRunnerVendorAccountQuotaBlocked(entry, now, scope)),
        );
        if (heldOther !== undefined) return heldOther.id;
        const active = pool.activeAccountId?.trim();
        if (active) return active;
      }
    }
    return undefined;
  };
  const previousAccountId = resolvePriorAccountId();
  const sameAccount =
    selectedAccountId === undefined ||
    previousAccountId === undefined ||
    selectedAccountId === previousAccountId;
  const continuesInPlace =
    targetRunner.id === row.machineId &&
    effectiveRuntime === row.runtime &&
    row.runtimeSessionId !== null &&
    sameAccount;
  if (!continuesInPlace) {
    if (deps.handOffToRunner === undefined) return { kind: 'not_resumable' };
    if (row.status === 'parked_offline') {
      writeSessionStatus(deps.db, { sessionId: row.id, status: 'rate_limited' });
    }
    const handedOff = await deps.handOffToRunner({
      sessionId: row.id,
      machineId: targetRunner.id,
      ...(selectedAccountId !== undefined ? { accountId: selectedAccountId } : {}),
      automatic: true,
    });
    return { kind: 'resumed', runEpoch: handedOff.runEpoch };
  }
  const effectiveAccountId = selectedAccountId ?? priorMetadata?.accountId;
  const committed = deps.db.transaction(
    () => {
      writeSessionStatus(deps.db, {
        sessionId: row.id,
        status: 'opening',
        closedAt: null,
        extra: { runEpoch },
      });
      if (linkedTodo !== undefined && linkedTodo.phase === 'queued') {
        writeTodoPhase(deps.db, {
          target: { todoId: linkedTodo.id },
          phase: 'building',
          phaseAt: nowMs(),
        });
      }
      const epochRestart = resolveFollowupEpochRestartInTransaction(deps, {
        sessionId: row.id,
        fromEpoch: row.runEpoch,
        nextEpoch: runEpoch,
      });
      const eventPlan = buildOarWorkerEventPlan(deps, {
        sessionId: row.id,
        runtime: effectiveRuntime,
        prompt: epochRestart?.prompt ?? input.prompt,
        ...(epochRestart === undefined ? { promptOrigin: input.promptOrigin } : {}),
        runEpoch,
        clientMessageId: epochRestart?.clientMessageId ?? input.clientMessageId,
        projectId,
        runner: targetRunner,
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
        ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
      });
      return { epochRestart, eventPlan };
    },
    { behavior: 'immediate' },
  );
  emitFollowupEpochRestartUserEcho(deps, {
    sessionId: row.id,
    runEpoch: row.runEpoch,
    restart: committed.epochRestart,
  });
  committed.eventPlan.recordMetadata();
  if (linkedTodo !== undefined && linkedTodo.phase === 'queued') {
    const refreshed = deps.readTodo?.(linkedTodo.id) ?? null;
    if (refreshed !== null && deps.hub) {
      try {
        deps.hub.publishTodoDoc(refreshed.teamId, refreshed);
      } catch (err) {
        deps.logger?.warn(
          { err, todoId: refreshed.id },
          'failed to publish refreshed todo doc after quota resume',
        );
      }
    }
  }
  deps.machineHub.sendToMachine(targetRunner.id, committed.eventPlan.event);
  return { kind: 'resumed', runEpoch };
}
