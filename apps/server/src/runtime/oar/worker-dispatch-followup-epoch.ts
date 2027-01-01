import {
  classifyRetryFailureWithCode,
  isAcpHistoryOnlySessionError,
  RETRY_PARKED_MARK,
  RETRY_STREAK_LIMIT,
} from '@cairn/shared';
import type { OarStreamStore } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import {
  epochHasExecutionEvidence,
  type FollowupRow,
  listPendingFollowupsForSession,
} from './worker-dispatch-followup-store.js';
import type { SessionRow } from './worker-dispatch-runner-selection.js';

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

export function epochFailure(
  store: OarStreamStore,
  sessionId: string,
  runEpoch: number,
): EpochFailure {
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

function retriesUsedUp(followups: readonly { failureStreak: number }[]): boolean {
  return followups.some((followup) => followup.failureStreak >= RETRY_STREAK_LIMIT);
}

export function failedEpochRetryStopped(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'store'>,
  row: Pick<SessionRow, 'id' | 'status' | 'runEpoch'>,
): boolean {
  if (row.status !== 'failed') return false;
  return (
    retriesUsedUp(listPendingFollowupsForSession(deps.db, row.id)) ||
    epochFailure(deps.store, row.id, row.runEpoch).deterministic
  );
}

interface TerminalFollowupPlan {
  followup: FollowupRow;
  delivered: boolean;
  streak?: { failureStreak: number; failureCause: string | null };
  retry: boolean;
}

export function planTerminalFollowups(
  deps: OarWorkerDispatchDeps,
  input: { sessionId: string; runEpoch: number; status: string },
): TerminalFollowupPlan[] {
  const hadProgress = epochHasExecutionEvidence(deps.store, input.sessionId, input.runEpoch);
  const failure =
    input.status === 'failed' ? epochFailure(deps.store, input.sessionId, input.runEpoch) : null;
  const pending = listPendingFollowupsForSession(deps.db, input.sessionId);
  const plans: TerminalFollowupPlan[] = [];
  for (const followup of pending) {
    if (followup.targetEpoch !== input.runEpoch) continue;
    if (followup.state === 'resuming' && hadProgress) {
      plans.push({ followup, delivered: true, retry: false });
    } else if (failure === null) {
      plans.push({ followup, delivered: false, retry: true });
    } else if (hadProgress) {
      plans.push({
        followup,
        delivered: false,
        streak: { failureStreak: 0, failureCause: null },
        retry: true,
      });
    } else {
      const failureStreak =
        followup.failureCause === failure.cause ? followup.failureStreak + 1 : 1;
      plans.push({
        followup,
        delivered: false,
        streak: { failureStreak, failureCause: failure.cause },
        retry: true,
      });
    }
  }
  if (failure === null) return plans;
  // One follow-up out of retries stops the whole session, so a newer one is not retried either.
  const planOf = new Map(plans.map((plan) => [plan.followup.id, plan]));
  const after = pending.flatMap((followup) => {
    const plan = planOf.get(followup.id);
    return plan?.delivered === true ? [] : [plan?.streak ?? followup];
  });
  return failure.deterministic || retriesUsedUp(after)
    ? plans.map((plan) => ({ ...plan, retry: false }))
    : plans;
}
