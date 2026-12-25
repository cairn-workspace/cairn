import type { ScheduleRecord, ScheduleTriggerSpec } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  assertWorkerScheduleInterval,
  createSchedule,
  isWorkerSchedule,
  ownerTimeZone,
  type ScheduleDeps,
  serverTimezone,
} from './schedules.js';

export const COORDINATOR_SEND_LATER_PREFIX = 'coordinator:send-later:';
export const WORKER_SEND_LATER_PREFIX = 'worker:send-later:';

export function isSendLaterSchedule(createdBy: string): boolean {
  return (
    createdBy.startsWith(COORDINATOR_SEND_LATER_PREFIX) ||
    createdBy.startsWith(WORKER_SEND_LATER_PREFIX)
  );
}

export function shouldDisableScheduleAfterFire(
  row: { readonly kind: string; readonly createdBy: string },
  options: { readonly recurring?: boolean; readonly triggerKind?: string } = {},
): boolean {
  if (options.recurring === true) return false;
  if (row.kind === 'event' || row.kind === 'webhook') return true;
  if (options.triggerKind === 'timeout') return true;
  return row.kind === 'once' && isSendLaterSchedule(row.createdBy);
}

export function scheduleFireStatePatch(
  row: { readonly kind: string; readonly createdBy: string },
  now: number,
  stepId: string,
  nextRunAt: number | null,
  recurring: boolean,
): {
  lastRunAt: number;
  lastRunStatus: string;
  lastRunError: null;
  retryNotBefore: null;
  lastRunStepId: string;
  nextRunAt: number | null;
  enabled?: false;
} {
  const disable = shouldDisableScheduleAfterFire(row, { recurring });
  return {
    lastRunAt: now,
    lastRunStatus: 'started',
    lastRunError: null,
    retryNotBefore: null,
    lastRunStepId: stepId,
    nextRunAt: recurring ? nextRunAt : null,
    ...(disable ? { enabled: false } : {}),
  };
}

export interface SendLaterTargetInput {
  readonly teamId: string;
  readonly createdBy: string;
  readonly note: string;
  readonly runAt?: number | string | undefined;
  readonly delaySeconds?: number | undefined;
  readonly todoId?: string | undefined;
  readonly chiefThreadId?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly tz?: string | undefined;
  readonly now?: number | undefined;
}

export function resolveSendLaterRunAt(
  input: {
    readonly runAt?: number | string | undefined;
    readonly delaySeconds?: number | undefined;
  },
  fromMs = nowMs(),
): number {
  const hasRunAt = input.runAt !== undefined;
  const hasDelay = input.delaySeconds !== undefined;
  if (hasRunAt === hasDelay) {
    throw new HttpError(400, 'send_later requires exactly one of runAt or delaySeconds');
  }
  let targetMs: number;
  if (hasDelay) {
    const seconds = input.delaySeconds;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
      throw new HttpError(400, 'delaySeconds must be a positive number');
    }
    targetMs = fromMs + Math.round(seconds * 1000);
  } else if (typeof input.runAt === 'number') {
    targetMs = input.runAt;
  } else if (typeof input.runAt === 'string') {
    targetMs = Date.parse(input.runAt.trim());
  } else {
    throw new HttpError(400, 'runAt must be an epoch millisecond timestamp or ISO string');
  }
  if (!Number.isSafeInteger(targetMs) || targetMs <= fromMs) {
    throw new HttpError(400, 'send_later target time must be in the future');
  }
  return targetMs;
}

export function scheduleSendLater(deps: ScheduleDeps, input: SendLaterTargetInput): ScheduleRecord {
  const note = input.note.trim();
  if (note === '') {
    throw new HttpError(400, 'send_later requires a non-empty note');
  }
  const fromMs = input.now ?? nowMs();
  const at = resolveSendLaterRunAt(input, fromMs);
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  if (isWorkerSchedule(input.createdBy)) {
    assertWorkerScheduleInterval(
      { kind: 'once', at, tz: tz || serverTimezone(), cron: null },
      fromMs,
    );
  }
  return createSchedule(deps, {
    teamId: input.teamId,
    createdBy: input.createdBy,
    kind: 'once',
    at,
    tz,
    prompt: note,
    ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
    ...(input.chiefThreadId !== undefined ? { chiefThreadId: input.chiefThreadId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
}

export function buildPrMergedTriggerSpec(input: {
  readonly prNumber: number;
  readonly repo?: string | undefined;
}): ScheduleTriggerSpec {
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) {
    throw new HttpError(400, 'prNumber must be a positive integer');
  }
  const repo = input.repo?.trim();
  return {
    source: 'github',
    topic: 'github.pull_request',
    filter: {
      all: [
        { path: 'action', equals: 'closed' },
        { path: 'pull_request.merged', equals: true },
        { path: 'pull_request.number', equals: input.prNumber },
        ...(repo ? [{ path: 'repository.full_name', equals: repo }] : []),
      ],
    },
  };
}

export interface SubscribePrInput {
  readonly teamId: string;
  readonly createdBy: string;
  readonly prNumber: number;
  readonly repo?: string | undefined;
  readonly note?: string | undefined;
  readonly todoId?: string | undefined;
  readonly chiefThreadId?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly tz?: string | undefined;
}

export function subscribeToPrMerge(deps: ScheduleDeps, input: SubscribePrInput): ScheduleRecord {
  const repo = input.repo?.trim();
  const label = repo ? `${repo}#${input.prNumber}` : `PR #${input.prNumber}`;
  const prompt = input.note?.trim() || `PR ${label} was merged. Resume follow-up.`;
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  return createSchedule(deps, {
    teamId: input.teamId,
    createdBy: input.createdBy,
    kind: 'event',
    tz,
    prompt,
    triggerSpec: buildPrMergedTriggerSpec({ prNumber: input.prNumber, repo }),
    ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
    ...(input.chiefThreadId !== undefined ? { chiefThreadId: input.chiefThreadId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
}
