import type { FailureClass } from '@botiverse/oar';
import { failureAdvice } from '@botiverse/oar/observe';
import {
  classifyRetryFailureWithCode,
  RETRY_AFTER_MIN_MS,
  RETRY_PARKED_MARK,
  RETRY_STREAK_LIMIT,
  type RetryFailureClass,
  type RetryFailureClassification,
  type RetryReasonCode,
  redactSecrets,
  runtimeUpdateRequired,
  type StepFailureCode,
  type StepFailureDetail,
  type TodoRetryState,
  WORKFLOW_PUSH_REFUSAL,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, session, todo } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { isLiveOarSessionStatus, workerSessionForTodo } from './queued-send.js';
import { pendingWorkerQuestions } from './worker-question-store.js';

export { RETRY_PARKED_MARK, RETRY_STREAK_LIMIT };
export const AUTOMATIC_RETRY_BASE_MS = 60_000;
export const AUTOMATIC_RETRY_CAP_MS = 30 * 60_000;

export function workflowPushRefused(error: string): boolean {
  return (
    error === WORKFLOW_PUSH_REFUSAL ||
    (error.startsWith(RETRY_PARKED_MARK) && error.endsWith(`Last error: ${WORKFLOW_PUSH_REFUSAL}`))
  );
}

export function automaticRestartBlocked(
  error: string,
  failureCode?: StepFailureCode | null,
): boolean {
  return workflowPushRefused(error) || retryIsParked(error, failureCode);
}

export function assertPermanentRefusalCleared(error: string | null): void {
  if (error !== null && workflowPushRefused(error)) throw new HttpError(409, WORKFLOW_PUSH_REFUSAL);
}

const DETAIL_MAX_CHARS = 80;
export const ERROR_SCAN_LIMIT = 8_192;

export function sanitizeDetail(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = String(redactSecrets(raw).value)
    .replace(/[\p{Cc}[\]()`]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DETAIL_MAX_CHARS);
  return cleaned === '' ? null : cleaned;
}

export interface RetryBuildSlice {
  id: string;
  todoId?: string;
  errorMessage: string | null;
  failureCode?: StepFailureCode | null;
  failureDetail?: StepFailureDetail | null;
  oarFailure?: FailureClass | null;
  oarFailureResetsAt?: string | null;
  retryAttempt: number;
  retryClass?: RetryFailureClass | null;
  retryNextAt?: number | null;
  retryParkReason?: RetryReasonCode | null;
  retryStreak?: number;
  retryStreakCode?: RetryReasonCode | null;
  retryStreakDone?: number;
}

const OAR_FAILURE_REASON_CODE: Readonly<Record<FailureClass, RetryReasonCode>> = {
  auth: 'auth',
  quota: 'quota',
  rate_limited: 'rate_limit',
  billing: 'spend_limit',
  model_unavailable: 'model_unavailable',
  overloaded: 'server_error',
  provider: 'server_error',
  runtime_exited: 'runtime_exited',
  invalid_request: 'config',
  output_schema: 'config',
  input_too_large: 'config',
  model_refused: 'config',
  limit_reached: 'config',
  unknown: 'unknown',
};

/** Classify an OAR `FailureClass` directly via `@botiverse/oar/observe` `failureAdvice`. */
export function classifyOarFailure(
  failure: FailureClass,
  opts?: { resetsAt?: string | null; now?: number },
): RetryFailureClassification {
  const reasonCode = OAR_FAILURE_REASON_CODE[failure];
  if (failure === 'unknown') {
    return {
      failureClass: 'unknown',
      reasonCode,
      retryAfterMs: null,
      resetAt: null,
    };
  }
  const advice = failureAdvice(failure);
  const failureClass: RetryFailureClass =
    advice.retry === 'no'
      ? 'permanent'
      : advice.retry === 'later'
        ? 'rate_limit'
        : failure === 'rate_limited'
          ? 'rate_limit'
          : 'transient';
  let resetAt: number | null = null;
  let retryAfterMs: number | null = null;
  if (failureClass === 'rate_limit' && opts?.resetsAt) {
    const parsed = Date.parse(opts.resetsAt);
    const now = opts.now ?? Date.now();
    if (Number.isFinite(parsed) && parsed > now) {
      resetAt = parsed;
      retryAfterMs = parsed - now;
    }
  }
  return {
    failureClass,
    reasonCode,
    retryAfterMs,
    resetAt,
  };
}

function classifyBuildSlice(
  row: Pick<RetryBuildSlice, 'errorMessage' | 'failureCode' | 'oarFailure' | 'oarFailureResetsAt'>,
  now: number,
): RetryFailureClassification {
  if (row.oarFailure != null) {
    return classifyOarFailure(row.oarFailure, {
      resetsAt: row.oarFailureResetsAt ?? null,
      now,
    });
  }
  return classifyRetryFailureWithCode(row.errorMessage ?? '', row.failureCode, now);
}

export function nextRetryAttempt(previousAttempt: number, continuesEpisode: boolean): number {
  return continuesEpisode ? previousAttempt + 1 : 0;
}

export interface RetryStreak {
  retryStreak: number;
  retryStreakCode: RetryReasonCode | null;
  retryStreakDone: number;
}

export function carriedRetryStreak(
  previous: Partial<RetryStreak> | undefined,
  continuesEpisode: boolean,
): RetryStreak {
  if (!continuesEpisode || previous === undefined) {
    return { retryStreak: 0, retryStreakCode: null, retryStreakDone: 0 };
  }
  return {
    retryStreak: previous.retryStreak ?? 0,
    retryStreakCode: previous.retryStreakCode ?? null,
    retryStreakDone: previous.retryStreakDone ?? 0,
  };
}

export function doneStepCount(db: Db, todoId: string): number {
  const ids = db
    .select({ id: build.id })
    .from(build)
    .where(eq(build.todoId, todoId))
    .all()
    .map((row) => row.id);
  const latest = db.select().from(todo).where(eq(todo.id, todoId)).get()?.latestBuildId;
  if (latest != null) ids.push(latest);
  if (ids.length === 0) return 0;
  return db
    .select({ id: session.id })
    .from(session)
    .where(and(inArray(session.id, [...new Set(ids)]), eq(session.status, 'completed')))
    .all().length;
}

export function retryIsParked(error: string, failureCode?: StepFailureCode | null): boolean {
  if (error.startsWith(RETRY_PARKED_MARK)) return true;
  if (error.startsWith('PR Auto-fix needs you:')) return false;
  return classifyRetryFailureWithCode(error, failureCode).failureClass === 'permanent';
}

export function runtimeUpdateReason(
  update: NonNullable<ReturnType<typeof runtimeUpdateRequired>>,
): string {
  const runtime = sanitizeDetail(update.runtime) ?? 'the agent runtime';
  const need = `this model needs ${runtime} ${update.required} or newer`;
  return update.current === null
    ? `${RETRY_PARKED_MARK}: ${need}. Update Cairn, then retry.`
    : `${RETRY_PARKED_MARK}: Cairn's built-in ${runtime} ${update.current} is too old: ${need}. Update Cairn, then retry.`;
}

export function failureNeedsHuman(
  errorMessage: string,
  failureCode?: StepFailureCode | null,
): boolean {
  if (retryIsParked(errorMessage, failureCode)) return true;
  return classifyRetryFailureWithCode(errorMessage, failureCode).failureClass === 'permanent';
}

export function nominalDelayForClass(
  failureClass: Exclude<RetryFailureClass, 'permanent'>,
  retryAttempt: number,
  retryAfterMs: number | null = null,
): number {
  if (failureClass === 'rate_limit' && retryAfterMs !== null) {
    return Math.max(RETRY_AFTER_MIN_MS, Math.min(retryAfterMs, AUTOMATIC_RETRY_CAP_MS));
  }
  return Math.min(AUTOMATIC_RETRY_BASE_MS * 2 ** retryAttempt, AUTOMATIC_RETRY_CAP_MS);
}

export function jitteredRetryDelayMs(
  nominalMs: number,
  fraction = 0.2,
  random: () => number = Math.random,
): number {
  const sample = Math.min(Math.max(random(), 0), 1);
  return Math.max(1_000, Math.round(nominalMs * (1 - sample * fraction)));
}

export function automaticRetryDelayMs(
  retryAttempt: number,
  failureClass: Exclude<RetryFailureClass, 'permanent'> = 'transient',
): number {
  return nominalDelayForClass(failureClass, retryAttempt);
}

export function automaticRetryDueAt(
  phaseAt: number,
  attemptOrBuild:
    | number
    | Pick<
        RetryBuildSlice,
        | 'retryAttempt'
        | 'retryClass'
        | 'retryNextAt'
        | 'errorMessage'
        | 'failureCode'
        | 'oarFailure'
        | 'oarFailureResetsAt'
      >,
): number {
  if (typeof attemptOrBuild === 'number') {
    return phaseAt + automaticRetryDelayMs(attemptOrBuild);
  }
  const classified = classifyBuildSlice(attemptOrBuild, phaseAt);
  const failureClass: Exclude<RetryFailureClass, 'permanent'> =
    attemptOrBuild.retryClass != null && attemptOrBuild.retryClass !== 'permanent'
      ? attemptOrBuild.retryClass
      : classified.failureClass === 'permanent'
        ? 'unknown'
        : classified.failureClass;
  const fallbackDueAt =
    phaseAt +
    nominalDelayForClass(failureClass, attemptOrBuild.retryAttempt, classified.retryAfterMs);
  if (attemptOrBuild.retryNextAt != null) {
    return Math.min(attemptOrBuild.retryNextAt, fallbackDueAt);
  }
  return fallbackDueAt;
}

export function resolvedClassFor(
  row: Pick<
    RetryBuildSlice,
    'errorMessage' | 'retryClass' | 'failureCode' | 'oarFailure' | 'oarFailureResetsAt'
  >,
  now: number,
) {
  const classified = classifyBuildSlice(row, now);
  const failureClass =
    row.oarFailure != null ? classified.failureClass : (row.retryClass ?? classified.failureClass);
  return { failureClass, classified };
}

export function automaticRetryOwed(db: Db, buildRow: RetryBuildSlice): boolean {
  if (buildRow.retryParkReason != null) return false;
  if (buildRow.oarFailure != null) {
    if (classifyOarFailure(buildRow.oarFailure).failureClass === 'permanent') return false;
  } else if (failureNeedsHuman(buildRow.errorMessage ?? '', buildRow.failureCode)) {
    return false;
  }
  if (pendingWorkerQuestions(db, buildRow.id).length > 0) return false;
  const direct = db.select().from(session).where(eq(session.id, buildRow.id)).get();
  if (direct !== undefined && isLiveOarSessionStatus(direct.status)) return false;
  if (buildRow.todoId !== undefined) {
    const task = db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
    const linked = task === undefined ? undefined : workerSessionForTodo(db, task);
    if (linked !== undefined && isLiveOarSessionStatus(linked.status)) return false;
  }
  return true;
}

export function todoRetryStateOf(
  db: Db,
  todoRow: Pick<typeof todo.$inferSelect, 'phase' | 'phaseAt'>,
  buildRow: RetryBuildSlice | undefined,
  now = nowMs(),
): TodoRetryState | null {
  if (todoRow.phase !== 'failed' || buildRow === undefined) return null;
  const error = buildRow.errorMessage ?? '';
  const { failureClass, classified } = resolvedClassFor(buildRow, now);
  if (automaticRetryOwed(db, buildRow)) {
    const scheduledClass: Exclude<RetryFailureClass, 'permanent'> =
      failureClass === 'permanent' ? 'unknown' : failureClass;
    const nextRetryAt = buildRow.retryNextAt ?? automaticRetryDueAt(todoRow.phaseAt, buildRow);
    return {
      state: 'scheduled',
      failureClass: scheduledClass,
      reasonCode: classified.reasonCode,
      attempt: buildRow.retryAttempt + 1,
      nextRetryAt,
    };
  }
  const reasonCode = buildRow.retryParkReason ?? classified.reasonCode;
  const errorSlice = error.length <= ERROR_SCAN_LIMIT ? error : error.slice(0, ERROR_SCAN_LIMIT);
  const update = runtimeUpdateRequired(errorSlice);
  const modelDetail =
    reasonCode === 'model_unavailable'
      ? (/model unavailable \(([^)\r\n]{1,120})\)/i.exec(errorSlice)?.[1] ??
        /(?:model_not_found|unsupported[ _-]model)\s*:\s*([\w./:-]{1,80})/i.exec(errorSlice)?.[1] ??
        null)
      : null;
  const detail = sanitizeDetail(
    update !== null
      ? `${update.runtime ?? 'Agent'} ${update.required}`
      : (modelDetail ?? (reasonCode === 'missing_tool' ? buildRow.failureDetail?.tool : null)),
  );
  return {
    state: 'parked',
    failureClass,
    reasonCode,
    attemptsMade: buildRow.retryAttempt,
    detail,
  };
}
