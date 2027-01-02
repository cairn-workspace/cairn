import { isWorkspaceTaskRole } from '@cairn/oar-runtime';
import {
  type GitReceipt,
  isEndedPhase,
  isOwnerWaitingTodoPhase,
  isSettledTodoPhase as isSharedSettledTodoPhase,
  LIVE_OR_WARM_OAR_SESSION_STATUSES,
  OAR_QUESTION_SESSION_PREFIX,
  parseWorkerHandBack,
  parseWorkerStaleMemoryHints,
  type RunVerificationSummary,
  type TodoRecord,
  taskShipSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { readWaitingQuotaWaits } from '../../accounts/providers/quota-classifier.js';
import type { Db } from '../../db/client.js';
import { session, todo } from '../../db/schema.js';
import { findMatchingGithubPrUrl } from '../../lib/github-pr-url.js';
import { nowMs } from '../../lib/ids.js';
import {
  type ReconcileStaleMemoryHintsResult,
  reconcileWorkerStaleMemoryHints,
} from '../../memory/memory-conflict.js';
import { appendWorkerCloseJournal } from '../../memory/memory-journal.js';
import { canTransitionPhase } from '../../runtime/tasks/phase.js';
import { continueMergeAfterCatchUp } from '../../runtime/tasks/task-ship.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { setTodoPhase } from '../../runtime/tasks/todos.js';
import { githubRepoOfProject, projectOfTodo } from '../../state/projects/git.js';
import {
  clearMainCatchUp,
  isCatchUpTurn,
  markMainCatchUpStuck,
  markMainCaughtUp,
} from '../../state/projects/main-catch-up.js';
import {
  formatActiveWatchSummary,
  readActiveTodoWatches,
} from '../../state/schedules/todo-watch-state.js';
import type { TeamStreamHub } from '../../system/events.js';
import {
  closeTaskCardsForSession,
  hasPendingParkedOarQuestion,
  openWorkerCard,
} from '../coordinator/coordinator-question-store.js';
import { baseBranchOf } from '../coordinator/delivery-fact.js';
import { mergeCardIsOutdated } from '../coordinator/wake-state.js';
import {
  hasWatchingCoordinator,
  wakeWatchingThreadsForWorkerCompletion,
} from '../coordinator/wakes.js';
import { restoreChiefWatchForWorkerSession } from '../coordinator/watch-store.js';
import { expireStalledStops } from './oar-stop-timeout.js';
import {
  disposeWarmWorkersWithoutRunner,
  failedEpochRetryOwed,
  hasPendingQuestionFollowup,
} from './oar-worker-dispatch.js';
import type { OarWorkerDispatchDeps, OarWorkerReconcileScope } from './oar-worker-dispatch-deps.js';
import { extractVerificationEvidence } from './verification-evidence.js';
import { enrichDeliverablesWithVisualInspection } from './worker-artifact-check.js';
import { parseWorkerNeedsOwner } from './worker-hand-back.js';
import { ingestNeedsOwnerWorkspaceAttachments } from './worker-needs-owner-attachments.js';
import { clearPendingScopeWait, resumeScopeUnblockedWorkers } from './worker-scope-dispatch.js';
import { releaseWorkerScopeLease } from './worker-scope-leases.js';
import {
  announceDeliverables,
  deliverWorkerReplyDiagrams,
  parkOarWorkerTodoForQuestion,
  surfaceWorkerDeliverables,
} from './worker-todo-sync-deliverables.js';
import {
  completedWakePrompt,
  failedWakePrompt,
  wholeHandBackFailure,
} from './worker-todo-sync-prompts.js';
import {
  assistantTextOf,
  completionWasAnnounced,
  directTerminalPhase,
  endMergeTurn,
  failureTextOf,
  gitReceiptHasChanges,
  hasUnmergedRepoChanges,
  isAutomationStartedTurn,
  isZeroFileNoChangeReceipt,
  joinAssistantText,
  latestGitReceiptEntry,
  linkedTodo,
  type OarWorkerTerminalStatus,
  type OarWorkerTodoSyncDeps,
  ownerFollowupTextOf,
  receiptLandedOnBase,
  recordsForEpoch,
  runCalledTool,
  type SurfacedDeliverable,
  wakeThreadOf,
  wakeUnlessQuiet,
  workerRecords,
} from './worker-todo-sync-state.js';

function isSystemFailureStatus(status: OarWorkerTerminalStatus): boolean {
  return status === 'failed' || status === 'rate_limited' || status === 'interrupted';
}

const syncTodoInFlightByDb = new WeakMap<object, Map<string, Promise<TodoRecord | null>>>();

function getSyncTodoInFlightMap(db: object): Map<string, Promise<TodoRecord | null>> {
  let map = syncTodoInFlightByDb.get(db);
  if (!map) {
    map = new Map<string, Promise<TodoRecord | null>>();
    syncTodoInFlightByDb.set(db, map);
  }
  return map;
}

export async function syncOarWorkerTodoStatus(
  deps: OarWorkerTodoSyncDeps,
  sessionRow: {
    id: string;
    teamId: string;
    kind: 'coordinator' | 'worker';
    runEpoch?: number;
    parentChiefThreadId?: string | null;
  },
  status: OarWorkerTerminalStatus,
  options: { fromStatus?: string; skipOwnerNotify?: boolean } = {},
): Promise<TodoRecord | null> {
  if (!isWorkspaceTaskRole(sessionRow.kind)) return null;
  if (status !== 'active') {
    clearPendingScopeWait(deps.db, sessionRow.id);
    const { unblockedSessionIds } = releaseWorkerScopeLease(deps.db, sessionRow.id);
    if (deps.dispatchDeps !== undefined && unblockedSessionIds.length > 0) {
      resumeScopeUnblockedWorkers(deps.dispatchDeps, unblockedSessionIds);
    }
  }
  const inflightMap = getSyncTodoInFlightMap(deps.db);
  const inflightKey = `${sessionRow.id}:${status}`;
  const prior = inflightMap.get(inflightKey);
  const run = (prior ?? Promise.resolve(null)).then(() =>
    syncOarWorkerTodoStatusInner(deps, sessionRow, status, options),
  );
  inflightMap.set(inflightKey, run);
  try {
    return await run;
  } finally {
    if (inflightMap.get(inflightKey) === run) {
      inflightMap.delete(inflightKey);
    }
  }
}

async function syncOarWorkerTodoStatusInner(
  deps: OarWorkerTodoSyncDeps,
  sessionRow: {
    id: string;
    teamId: string;
    kind: 'coordinator' | 'worker';
    runEpoch?: number;
    parentChiefThreadId?: string | null;
  },
  status: OarWorkerTerminalStatus,
  options: { fromStatus?: string; skipOwnerNotify?: boolean } = {},
): Promise<TodoRecord | null> {
  const row = linkedTodo(deps.db, sessionRow.id);
  if (row === undefined || row.teamId !== sessionRow.teamId) return null;
  const record = getTodo(deps, row.id);
  if (record === null) return null;

  if (status === 'active') {
    if (record.phase === 'building' || record.phase === 'closed' || record.archivedAt !== null) {
      return record;
    }
    const at = nowMs();
    writeTodoPhase(deps.db, {
      target: { todoId: record.id },
      phase: 'building',
      phaseAt: at,
      lastRunAt: at,
      nextVersion: record.v + 1,
    });
    const updated = getTodo(deps, record.id);
    if (updated !== null) deps.hub.publishTodoDoc(updated.teamId, updated);
    restoreChiefWatchForWorkerSession(deps, { teamId: record.teamId, sessionId: sessionRow.id });
    return updated;
  }

  if (status === 'rate_limited' && readWaitingQuotaWaits(deps.db, [sessionRow.id]).size > 0) {
    return record;
  }
  if (
    deps.dataDir !== undefined &&
    (status === 'completed' || status === 'failed' || status === 'disposed')
  ) {
    await appendWorkerCloseJournal(
      { db: deps.db, dataDir: deps.dataDir, store: deps.store },
      sessionRow.id,
    );
  }
  const resumedFromLive =
    options.fromStatus !== undefined &&
    (LIVE_OR_WARM_OAR_SESSION_STATUSES as readonly string[]).includes(options.fromStatus);
  const warmIdleDisposal =
    status === 'disposed' &&
    (options.fromStatus === 'warm_idle' ||
      options.fromStatus === 'completed' ||
      options.fromStatus === 'waiting_question');
  const isProcessColdStatus =
    status === 'disposed' ||
    status === 'interrupted' ||
    status === 'failed' ||
    status === 'rate_limited';
  const activeWatch = readActiveTodoWatches(deps.db, [record.id]).get(record.id) ?? null;
  const completedIdleDisposal =
    status === 'disposed' &&
    (options.fromStatus === 'warm_idle' || options.fromStatus === 'completed');
  const isSettledTodoPhase = (phase: string) =>
    isSharedSettledTodoPhase(phase) ||
    (warmIdleDisposal && phase === 'building') ||
    (phase === 'needs_input' &&
      (warmIdleDisposal || hasPendingParkedOarQuestion(deps.db, sessionRow.id))) ||
    (status === 'disposed' && activeWatch !== null && phase === 'building') ||
    (phase === 'building' && completedIdleDisposal) ||
    (isProcessColdStatus && isOwnerWaitingTodoPhase(phase));
  const disposalAfterSettled = isProcessColdStatus && isSettledTodoPhase(record.phase);
  const duplicateCompleted =
    status === 'completed' &&
    !resumedFromLive &&
    (record.phase === 'waiting_merge' || record.phase === 'needs_input');
  if (
    record.archivedAt !== null ||
    record.phase === 'closed' ||
    disposalAfterSettled ||
    duplicateCompleted ||
    (isSystemFailureStatus(status) && record.phase === 'failed') ||
    (!resumedFromLive &&
      !(status === 'completed' && record.phase === 'stopped') &&
      (record.phase === status || isEndedPhase(record.phase)))
  ) {
    return record;
  }
  const dbSession = deps.db
    .select({
      runEpoch: session.runEpoch,
      ship: session.ship,
      parentChiefThreadId: session.parentChiefThreadId,
      dispatchClientMessageId: session.dispatchClientMessageId,
      closedAt: session.closedAt,
    })
    .from(session)
    .where(eq(session.id, sessionRow.id))
    .get();
  const targetEpoch = sessionRow.runEpoch ?? dbSession?.runEpoch;
  const records = await workerRecords(deps, sessionRow.id);
  const currentEpoch = deps.db
    .select({ runEpoch: session.runEpoch })
    .from(session)
    .where(eq(session.id, sessionRow.id))
    .get()?.runEpoch;
  if (targetEpoch !== undefined && currentEpoch !== undefined && currentEpoch > targetEpoch) {
    return getTodo(deps, record.id);
  }
  const latestRecord = getTodo(deps, record.id);
  if (
    latestRecord === null ||
    latestRecord.archivedAt !== null ||
    latestRecord.phase === 'closed' ||
    (isProcessColdStatus && isSettledTodoPhase(latestRecord.phase)) ||
    (status === 'completed' &&
      !resumedFromLive &&
      (latestRecord.phase === 'waiting_merge' || latestRecord.phase === 'needs_input')) ||
    (isSystemFailureStatus(status) && latestRecord.phase === 'failed') ||
    (!resumedFromLive &&
      !(status === 'completed' && latestRecord.phase === 'stopped') &&
      (latestRecord.phase === status || isEndedPhase(latestRecord.phase)))
  ) {
    return latestRecord;
  }
  // The report and the sweep can both be here for one completion. Nothing below awaits before the
  // wake is written, so whoever comes second sees it.
  if (
    status === 'completed' &&
    typeof dbSession?.closedAt === 'number' &&
    completionWasAnnounced(deps.db, record.id, dbSession.closedAt)
  ) {
    return latestRecord;
  }
  const latestReceipt = latestGitReceiptEntry(records);
  const gitReceipt = latestReceipt?.receipt ?? null;
  const receiptHasChanges = gitReceiptHasChanges(gitReceipt);
  let currentRecord = latestRecord;
  if (receiptHasChanges && !currentRecord.hasChanges) {
    deps.db
      .update(todo)
      .set({ hasChanges: true, v: currentRecord.v + 1 })
      .where(eq(todo.id, currentRecord.id))
      .run();
    currentRecord = getTodo(deps, currentRecord.id) ?? currentRecord;
  } else if (isZeroFileNoChangeReceipt(gitReceipt) && currentRecord.hasChanges) {
    deps.db
      .update(todo)
      .set({ hasChanges: false, v: currentRecord.v + 1 })
      .where(eq(todo.id, currentRecord.id))
      .run();
    currentRecord = getTodo(deps, currentRecord.id) ?? currentRecord;
  }
  const settledShip = dbSession?.ship ?? gitReceipt?.ship ?? null;
  const ownerFollowup = ownerFollowupTextOf(records, targetEpoch);
  const parentThreadId = sessionRow.parentChiefThreadId ?? dbSession?.parentChiefThreadId;
  const threadId = wakeThreadOf(deps, currentRecord, parentThreadId);
  const catchingUp = isCatchUpTurn(deps, sessionRow.id, targetEpoch);
  const epochRecords = recordsForEpoch(records, targetEpoch);
  const verification = extractVerificationEvidence(epochRecords) ?? null;
  const surfaceChatOutputs = () => {
    const nextSurfaced =
      deps.quietWakes === true
        ? []
        : surfaceWorkerDeliverables(deps, {
            sessionId: sessionRow.id,
            record: currentRecord,
            threadId,
          });
    const nextInspected = enrichDeliverablesWithVisualInspection(deps.attachmentsDir, nextSurfaced);
    deliverWorkerReplyDiagrams(deps, {
      sessionId: sessionRow.id,
      record: currentRecord,
      text: joinAssistantText(epochRecords),
    });
    return {
      surfaced: nextSurfaced,
      inspectedDeliverables: nextInspected,
      announce: () => announceDeliverables(deps.store, sessionRow.id, nextSurfaced),
    };
  };
  if (status === 'completed') {
    if (
      hasPendingParkedOarQuestion(deps.db, sessionRow.id) ||
      hasPendingQuestionFollowup(deps.db, sessionRow.id)
    ) {
      surfaceChatOutputs();
      return parkOarWorkerTodoForQuestion(deps, {
        id: sessionRow.id,
        teamId: sessionRow.teamId,
        parentChiefThreadId: parentThreadId ?? null,
      });
    }
    const result = assistantTextOf(records, targetEpoch);
    if (catchingUp) {
      surfaceChatOutputs();
      const handBack = parseWorkerHandBack(result);
      const stuckReason =
        parseWorkerNeedsOwner(result) ?? (handBack?.scope === 'whole' ? handBack.reason : null);
      if (stuckReason !== null) {
        markMainCatchUpStuck(deps, sessionRow.id, stuckReason);
        endMergeTurn(deps, sessionRow.id);
      } else markMainCaughtUp(deps, sessionRow.id);
      const settled = settleCatchUpTurn(deps, currentRecord, threadId);
      const dispatchDeps = deps.dispatchDeps;
      if (stuckReason === null && dispatchDeps !== undefined) {
        continueMergeAfterCatchUp({ ...deps, dispatchDeps }, sessionRow.id).catch(
          (error: unknown) => {
            dispatchDeps.logger?.warn(
              { err: error, sessionId: sessionRow.id },
              'merging after catching up with main failed',
            );
          },
        );
      }
      return settled;
    }
    const baseBranch = baseBranchOf(deps.db, currentRecord.projectId);
    const unmerged = hasUnmergedRepoChanges({
      latestReceipt,
      settledShip,
      hasRecordedChanges: currentRecord.hasChanges,
      baseBranch,
    });
    const landedOnBase = receiptLandedOnBase(gitReceipt, baseBranch, latestRecord.hasChanges);
    const handBack = parseWorkerHandBack(result);
    if (handBack?.scope === 'whole') {
      const { inspectedDeliverables, announce } = surfaceChatOutputs();
      return settleWorkerFailed(deps, {
        record,
        currentRecord,
        sessionId: sessionRow.id,
        threadId,
        failure: wholeHandBackFailure(handBack),
        gitReceipt,
        ownerFollowup,
        deliverables: announce(),
        allDeliverables: inspectedDeliverables,
        verification,
        phase: 'failed',
      });
    }
    const completedPhase: 'needs_input' | 'waiting_merge' | 'done' | 'building' | null =
      parseWorkerNeedsOwner(result) !== null
        ? 'needs_input'
        : unmerged
          ? 'waiting_merge'
          : activeWatch !== null &&
              activeWatch.kind === 'pr' &&
              settledShip?.prUrl !== undefined &&
              Number(/\/pull\/(\d+)\b/.exec(settledShip.prUrl)?.[1]) !== activeWatch.prNumber
            ? currentRecord.phase === 'building'
              ? null
              : 'building'
            : settledShip?.state === 'shipped' || landedOnBase
              ? 'done'
              : activeWatch !== null
                ? currentRecord.phase === 'building'
                  ? null
                  : 'building'
                : currentRecord.hasChanges || currentRecord.phase === 'waiting_merge'
                  ? 'done'
                  : currentRecord.mode === 'plan' ||
                      currentRecord.mode === 'lookup' ||
                      deps.quietWakes === true ||
                      (sessionRow.parentChiefThreadId === null &&
                        !hasWatchingCoordinator(deps.db, currentRecord.teamId, currentRecord.id))
                    ? 'needs_input'
                    : currentRecord.phase === 'needs_input'
                      ? 'building'
                      : currentRecord.phase === 'stopped'
                        ? 'done'
                        : null;
    const hasOpenQuestionCard =
      openWorkerCard(deps.db, {
        threadId,
        sessionId: sessionRow.id,
        markerPrefix: OAR_QUESTION_SESSION_PREFIX,
      }) !== null;
    const quietAutomationWatchWait =
      isAutomationStartedTurn(records, targetEpoch, dbSession?.dispatchClientMessageId) &&
      activeWatch !== null &&
      !mergeCardIsOutdated(deps.db, threadId, sessionRow.id, gitReceipt?.headSha) &&
      handBack === null &&
      parseWorkerNeedsOwner(result) === null &&
      !hasOpenQuestionCard &&
      !landedOnBase &&
      completedPhase !== 'done' &&
      completedPhase !== 'needs_input';
    const { surfaced, inspectedDeliverables } = quietAutomationWatchWait
      ? {
          surfaced: [] as SurfacedDeliverable[],
          inspectedDeliverables: [] as SurfacedDeliverable[],
        }
      : surfaceChatOutputs();
    let effectiveResult = result;
    let effectiveSurfaced = surfaced;
    let effectiveInspected = inspectedDeliverables;
    if (
      completedPhase === 'needs_input' &&
      effectiveResult !== null &&
      deps.attachmentsDir !== undefined
    ) {
      const workspaceMeta = deps.store.readSessionMetadata(sessionRow.id)?.workspace;
      const workspaceDir = workspaceMeta?.repoKind === 'local' ? workspaceMeta.localPath : null;
      const ingested = ingestNeedsOwnerWorkspaceAttachments(
        {
          db: deps.db,
          attachmentsDir: deps.attachmentsDir,
          ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
        },
        {
          sessionId: sessionRow.id,
          todoId: currentRecord.id,
          threadId,
          workspaceDir,
          text: effectiveResult,
        },
      );
      effectiveResult = ingested.text;
      if (ingested.attachedIds.length > 0 && deps.quietWakes !== true) {
        effectiveSurfaced = surfaceWorkerDeliverables(deps, {
          sessionId: sessionRow.id,
          record: currentRecord,
          threadId,
        });
        effectiveInspected = enrichDeliverablesWithVisualInspection(
          deps.attachmentsDir,
          effectiveSurfaced,
        );
      }
    }
    if (
      unmerged &&
      currentRecord.projectId !== null &&
      gitReceipt?.headSha != null &&
      gitReceipt.branch !== '' &&
      gitReceipt.branch !== baseBranchOf(deps.db, currentRecord.projectId) &&
      (settledShip === null ||
        settledShip.prUrl === undefined ||
        (settledShip.headSha !== undefined && settledShip.headSha !== gitReceipt.headSha))
    ) {
      const repoRef = githubRepoOfProject(
        projectOfTodo(deps.db, {
          projectId: currentRecord.projectId,
          teamId: currentRecord.teamId,
        }),
      );
      const prMatch = repoRef !== null ? findMatchingGithubPrUrl(result, repoRef) : null;
      if (prMatch !== null) {
        const at = nowMs();
        deps.db
          .update(session)
          .set({
            ship: taskShipSchema.parse({
              state: 'shipped',
              target: gitReceipt.branch,
              headSha: gitReceipt.headSha,
              prUrl: prMatch.url,
              ...(settledShip?.ownerMessageId !== undefined
                ? { ownerMessageId: settledShip.ownerMessageId }
                : {}),
              at,
            }),
            updatedAt: at,
          })
          .where(eq(session.id, sessionRow.id))
          .run();
      }
    }
    if (completedPhase !== null && currentRecord.phase !== completedPhase) {
      if (canTransitionPhase(currentRecord.phase, completedPhase)) {
        setTodoPhase(
          deps,
          currentRecord.id,
          completedPhase,
          { lastRunAt: nowMs() },
          {
            silentNotification: true,
            silentSettleThreadId: threadId,
            ...(options.skipOwnerNotify === true || quietAutomationWatchWait
              ? { skipOwnerNotify: true }
              : {}),
          },
        );
      } else {
        directTerminalPhase(deps, currentRecord, completedPhase);
      }
    } else if (activeWatch !== null) {
      const refreshed = getTodo(deps, currentRecord.id);
      if (refreshed !== null) deps.hub.publishTodoDoc(refreshed.teamId, refreshed);
    }
    let staleMemoryOutcome: ReconcileStaleMemoryHintsResult | null = null;
    const staleHints = parseWorkerStaleMemoryHints(result);
    if (staleHints.length > 0 && deps.dataDir !== undefined) {
      try {
        staleMemoryOutcome = reconcileWorkerStaleMemoryHints(
          { db: deps.db, dataDir: deps.dataDir },
          {
            scope: { teamId: record.teamId, projectId: record.projectId ?? null },
            hints: staleHints,
          },
        );
      } catch {
        staleMemoryOutcome = null;
      }
    }
    if (quietAutomationWatchWait) {
      return getTodo(deps, record.id);
    }
    wakeUnlessQuiet(deps, threadId, {
      todoId: currentRecord.id,
      sessionId: sessionRow.id,
      status: 'completed',
      body: completedWakePrompt(
        currentRecord,
        effectiveResult,
        announceDeliverables(deps.store, sessionRow.id, effectiveSurfaced),
        effectiveInspected,
        sessionRow.id,
        gitReceipt,
        ownerFollowup,
        staleMemoryOutcome,
        verification,
        completedPhase === 'needs_input' &&
          openWorkerCard(deps.db, {
            threadId,
            sessionId: sessionRow.id,
            markerPrefix: OAR_QUESTION_SESSION_PREFIX,
          }) !== null,
        activeWatch !== null && completedPhase !== 'needs_input' && completedPhase !== 'done'
          ? formatActiveWatchSummary(activeWatch)
          : undefined,
        runCalledTool(epochRecords),
      ),
      scopeProjectId: record.projectId,
    });
    if (completedPhase === null && deps.quietWakes !== true) {
      wakeWatchingThreadsForWorkerCompletion(deps, currentRecord, threadId);
    }
    return getTodo(deps, record.id);
  }

  const { inspectedDeliverables, announce } = surfaceChatOutputs();
  if (status === 'disposed') {
    const keepParked = hasPendingParkedOarQuestion(deps.db, sessionRow.id);
    closeTaskCardsForSession(
      { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
      sessionRow.id,
      'The worker stopped before this question was answered.',
      { cancelKind: 'task_ended', includeParked: !keepParked },
    );
    clearMainCatchUp(deps, sessionRow.id);
    if (catchingUp) endMergeTurn(deps, sessionRow.id);
    if (canTransitionPhase(record.phase, 'stopped')) {
      setTodoPhase(
        deps,
        record.id,
        'stopped',
        { lastRunAt: nowMs() },
        { cause: 'stop', silentNotification: true, silentSettleThreadId: threadId },
      );
    } else {
      directTerminalPhase(deps, record, 'stopped');
    }
    return getTodo(deps, record.id);
  }

  if (
    status === 'failed' &&
    targetEpoch !== undefined &&
    deps.dispatchDeps !== undefined &&
    failedEpochRetryOwed(deps.dispatchDeps, { sessionId: sessionRow.id, runEpoch: targetEpoch })
  ) {
    return getTodo(deps, record.id);
  }
  if (catchingUp && status === 'rate_limited') return getTodo(deps, record.id);
  const failure =
    status === 'rate_limited' || status === 'interrupted'
      ? failureTextOf(records, sessionRow.id, targetEpoch) ||
        `worker session ended with status ${status}`
      : failureTextOf(records, sessionRow.id, targetEpoch);
  if (catchingUp) {
    markMainCatchUpStuck(deps, sessionRow.id, failure?.trim() || `the catch-up turn ${status}`);
    endMergeTurn(deps, sessionRow.id);
    return settleCatchUpTurn(deps, currentRecord, threadId);
  }
  return settleWorkerFailed(deps, {
    record,
    currentRecord,
    sessionId: sessionRow.id,
    threadId,
    failure,
    gitReceipt,
    ownerFollowup,
    deliverables: announce(),
    allDeliverables: inspectedDeliverables,
    verification,
    phase: settledShip?.state === 'failed' && currentRecord.hasChanges ? 'waiting_merge' : 'failed',
  });
}

function settleCatchUpTurn(
  deps: OarWorkerTodoSyncDeps,
  currentRecord: TodoRecord,
  threadId: string,
): TodoRecord | null {
  const latest = getTodo(deps, currentRecord.id) ?? currentRecord;
  if (latest.phase === 'waiting_merge') return latest;
  if (canTransitionPhase(latest.phase, 'waiting_merge')) {
    setTodoPhase(
      deps,
      latest.id,
      'waiting_merge',
      { lastRunAt: nowMs() },
      { silentNotification: true, silentSettleThreadId: threadId },
    );
  } else {
    directTerminalPhase(deps, latest, 'waiting_merge');
  }
  return getTodo(deps, latest.id);
}

function settleWorkerFailed(
  deps: OarWorkerTodoSyncDeps,
  input: {
    record: TodoRecord;
    currentRecord: TodoRecord;
    sessionId: string;
    threadId: string;
    failure: string | null;
    gitReceipt: GitReceipt | null;
    ownerFollowup: string | null;
    deliverables?: readonly SurfacedDeliverable[];
    allDeliverables?: readonly SurfacedDeliverable[];
    verification?: RunVerificationSummary | null;
    phase: 'waiting_merge' | 'failed';
  },
): TodoRecord | null {
  const { record, currentRecord, threadId } = input;
  closeTaskCardsForSession(
    { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
    input.sessionId,
    'The worker ended before this question was answered.',
    { cancelKind: 'task_ended' },
  );
  const { stepId: wakeStepId } = wakeUnlessQuiet(deps, threadId, {
    todoId: record.id,
    sessionId: input.sessionId,
    status: 'failed',
    body: failedWakePrompt(
      record,
      input.failure,
      input.gitReceipt,
      input.ownerFollowup,
      input.deliverables,
      input.allDeliverables,
      input.verification ?? null,
    ),
    scopeProjectId: record.projectId,
  });
  if (currentRecord.phase !== input.phase) {
    if (canTransitionPhase(currentRecord.phase, input.phase)) {
      setTodoPhase(
        deps,
        record.id,
        input.phase,
        { lastRunAt: nowMs() },
        {
          silentNotification: true,
          silentSettleThreadId: threadId,
          ...(wakeStepId !== undefined ? { adoptedWakeStepId: wakeStepId } : {}),
        },
      );
    } else {
      directTerminalPhase(deps, currentRecord, input.phase);
    }
  }
  return getTodo(deps, record.id);
}
export function markReconciledWorkerTodoFailed(
  deps: { db: Db; hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined },
  sessionId: string,
): void {
  closeTaskCardsForSession(
    { db: deps.db },
    sessionId,
    'The worker failed while opening before this question was answered.',
    { cancelKind: 'task_ended' },
  );
  const row = linkedTodo(deps.db, sessionId);
  if (row === undefined || row.phase === 'failed' || isEndedPhase(row.phase)) return;
  writeTodoPhase(deps.db, {
    target: { todoId: row.id },
    phase: 'failed',
    phaseAt: nowMs(),
    nextVersion: row.v + 1,
  });
  const updated = getTodo({ db: deps.db }, row.id);
  if (updated !== null) deps.hub?.publishTodoDoc(updated.teamId, updated);
}

export function reconcileOpeningWorkerSessions(
  deps: OarWorkerDispatchDeps,
  scope: OarWorkerReconcileScope = {},
): void {
  expireStalledStops(deps.db);
  disposeWarmWorkersWithoutRunner(deps, scope);
  const reconciled = deps.store.reconcileOpeningSessions({
    kind: 'worker',
    isMachineConnected: (machineId) => deps.machineHub.isConnected(machineId),
    ...scope,
  });
  for (const entry of reconciled) {
    deps.logger?.warn(
      { sessionId: entry.sessionId, machineId: entry.machineId, reason: entry.reason },
      'OAR worker session failed while opening',
    );
    markReconciledWorkerTodoFailed(
      deps.hub === undefined ? { db: deps.db } : { db: deps.db, hub: deps.hub },
      entry.sessionId,
    );
  }
}
