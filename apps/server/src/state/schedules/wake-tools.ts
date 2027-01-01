import {
  type AutomationFilter,
  PR_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS,
  PR_SUBSCRIPTION_DEFAULT_MAX_WAKES,
  PR_SUBSCRIPTION_MAX_DEBOUNCE_MS,
  PR_SUBSCRIPTION_MAX_WAKES,
  type PrSubscriptionEvent,
  type ScheduleRecord,
  type ScheduleTriggerSpec,
  type UserRecord,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { project, schedule } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { newWebhookToken } from '../../lib/webhook-token.js';
import { githubRepoOfProject } from '../projects/git.js';
import {
  assertWorkerScheduleInterval,
  createSchedule,
  deleteSchedule,
  isWorkerSchedule,
  ownerTimeZone,
  type ScheduleDeps,
  serverTimezone,
} from './schedules.js';
import { type ScriptWatchHub, stopScriptWatchOnMachine } from './script-watch.js';

export const COORDINATOR_SEND_LATER_PREFIX = 'coordinator:send-later:';
export const WORKER_SEND_LATER_PREFIX = 'worker:send-later:';

export function isSendLaterSchedule(createdBy: string): boolean {
  return (
    createdBy.startsWith(COORDINATOR_SEND_LATER_PREFIX) ||
    createdBy.startsWith(WORKER_SEND_LATER_PREFIX)
  );
}

export function shouldDisableScheduleAfterFire(
  row: {
    readonly kind: string;
    readonly createdBy: string;
    readonly triggerSpec?: ScheduleTriggerSpec | null | undefined;
  },
  options: { readonly recurring?: boolean; readonly triggerKind?: string } = {},
): boolean {
  if (options.recurring === true) return false;
  if (row.kind === 'event' && row.triggerSpec?.prSubscription !== undefined) return false;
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
  readonly machineHub?: ScriptWatchHub | undefined;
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
  if (input.todoId !== undefined && input.machineHub !== undefined) {
    const existing = deps.db.select().from(schedule).where(eq(schedule.todoId, input.todoId)).get();
    if (existing !== undefined) stopScriptWatchOnMachine(input.machineHub, existing);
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
  readonly events?: readonly PrSubscriptionEvent[] | undefined;
  readonly headSha?: string | undefined;
  readonly allowedAuthors?: readonly string[] | undefined;
  readonly selfAuthors?: readonly string[] | undefined;
  readonly maxWakes?: number | undefined;
  readonly debounceMs?: number | undefined;
  readonly todoId?: string | undefined;
  readonly chiefThreadId?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly tz?: string | undefined;
  readonly machineHub?: ScriptWatchHub | undefined;
}

function normalizePrEvents(
  events?: readonly PrSubscriptionEvent[] | undefined,
): PrSubscriptionEvent[] {
  if (events === undefined || events.length === 0) return ['merged'];
  const unique: PrSubscriptionEvent[] = [];
  for (const ev of events) {
    if (!unique.includes(ev)) unique.push(ev);
  }
  return unique;
}

export function buildPrSubscriptionTriggerSpec(input: {
  readonly prNumber: number;
  readonly repo?: string | undefined;
  readonly events?: readonly PrSubscriptionEvent[] | undefined;
  readonly headSha?: string | undefined;
  readonly allowedAuthors?: readonly string[] | undefined;
  readonly selfAuthors?: readonly string[] | undefined;
  readonly maxWakes?: number | undefined;
  readonly debounceMs?: number | undefined;
}): ScheduleTriggerSpec {
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) {
    throw new HttpError(400, 'prNumber must be a positive integer');
  }
  const events = normalizePrEvents(input.events);
  const isMergeOnly =
    events.length === 1 &&
    events[0] === 'merged' &&
    input.headSha === undefined &&
    input.allowedAuthors === undefined &&
    input.selfAuthors === undefined &&
    input.maxWakes === undefined &&
    input.debounceMs === undefined;
  if (isMergeOnly) {
    return buildPrMergedTriggerSpec({ prNumber: input.prNumber, repo: input.repo });
  }
  const maxWakes = input.maxWakes ?? PR_SUBSCRIPTION_DEFAULT_MAX_WAKES;
  if (!Number.isInteger(maxWakes) || maxWakes < 1 || maxWakes > PR_SUBSCRIPTION_MAX_WAKES) {
    throw new HttpError(
      400,
      `maxWakes must be an integer between 1 and ${PR_SUBSCRIPTION_MAX_WAKES}`,
    );
  }
  const debounceMs = input.debounceMs ?? PR_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS;
  if (
    !Number.isInteger(debounceMs) ||
    debounceMs < 0 ||
    debounceMs > PR_SUBSCRIPTION_MAX_DEBOUNCE_MS
  ) {
    throw new HttpError(
      400,
      `debounceMs must be an integer between 0 and ${PR_SUBSCRIPTION_MAX_DEBOUNCE_MS}`,
    );
  }
  const repo = input.repo?.trim();
  const headSha = input.headSha?.trim();
  const allowedAuthors = input.allowedAuthors?.map((a) => a.trim()).filter((a) => a !== '');
  const selfAuthors = input.selfAuthors?.map((a) => a.trim()).filter((a) => a !== '');
  return {
    source: 'github',
    prSubscription: {
      prNumber: input.prNumber,
      ...(repo ? { repo } : {}),
      events,
      ...(headSha ? { headSha } : {}),
      ...(allowedAuthors && allowedAuthors.length > 0 ? { allowedAuthors } : {}),
      ...(selfAuthors && selfAuthors.length > 0 ? { selfAuthors } : {}),
      maxWakes,
      wakeCount: 0,
      debounceMs,
    },
  };
}

export function subscribeToPrMerge(deps: ScheduleDeps, input: SubscribePrInput): ScheduleRecord {
  let repo = input.repo?.trim() || undefined;
  if (repo === undefined && input.projectId != null) {
    const projectRow = deps.db.select().from(project).where(eq(project.id, input.projectId)).get();
    const ref = githubRepoOfProject(projectRow);
    if (ref !== null) repo = `${ref.owner}/${ref.repo}`;
  }
  const events = normalizePrEvents(input.events);
  const label = repo ? `${repo}#${input.prNumber}` : `PR #${input.prNumber}`;
  const defaultNote =
    events.length === 1 && events[0] === 'merged'
      ? `PR ${label} was merged. Resume follow-up.`
      : `Update received on ${label} (${events.join(', ')}). Inspect and respond in this thread.`;
  const prompt = input.note?.trim() || defaultNote;
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  if (input.todoId !== undefined && input.machineHub !== undefined) {
    const existing = deps.db.select().from(schedule).where(eq(schedule.todoId, input.todoId)).get();
    if (existing !== undefined) stopScriptWatchOnMachine(input.machineHub, existing);
  }
  return createSchedule(deps, {
    teamId: input.teamId,
    createdBy: input.createdBy,
    kind: 'event',
    tz,
    prompt,
    triggerSpec: buildPrSubscriptionTriggerSpec({
      prNumber: input.prNumber,
      repo,
      events: input.events,
      headSha: input.headSha,
      allowedAuthors: input.allowedAuthors,
      selfAuthors: input.selfAuthors,
      maxWakes: input.maxWakes,
      debounceMs: input.debounceMs,
    }),
    ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
    ...(input.chiefThreadId !== undefined ? { chiefThreadId: input.chiefThreadId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
}

export const WATCH_URL_MIN_TIMEOUT_SECONDS = 60;
export const WATCH_URL_MAX_TIMEOUT_SECONDS = 604_800;
const DEFAULT_WATCH_URL_NOTE =
  'Webhook callback received on watched URL. Inspect the payload and continue.';

export function resolveWebhookUrl(
  token: string,
  origin?: string,
): { webhookUrl: string; webhookPath: string } {
  const webhookPath = `/api/webhook/schedule/${token}`;
  const rawBase =
    (origin ?? '').trim() ||
    (process.env.CAIRN_PUBLIC_URL ?? '').trim() ||
    (process.env.CAIRN_WEB_ORIGIN ?? '').trim();
  const base = rawBase.replace(/\/+$/, '');
  return {
    webhookUrl: base !== '' ? `${base}${webhookPath}` : webhookPath,
    webhookPath,
  };
}

export interface WatchUrlInput {
  readonly teamId: string;
  readonly createdBy: string;
  readonly note?: string | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly filter?: AutomationFilter | undefined;
  readonly todoId?: string | undefined;
  readonly chiefThreadId?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly tz?: string | undefined;
  readonly origin?: string | undefined;
  readonly machineHub?: ScriptWatchHub | undefined;
}

export type WatchUrlResult = ScheduleRecord & {
  webhookUrl: string;
  webhookPath: string;
};

export function createWatchUrl(deps: ScheduleDeps, input: WatchUrlInput): WatchUrlResult {
  let wait: ScheduleTriggerSpec['wait'];
  if (input.timeoutSeconds !== undefined) {
    if (
      typeof input.timeoutSeconds !== 'number' ||
      !Number.isFinite(input.timeoutSeconds) ||
      input.timeoutSeconds < WATCH_URL_MIN_TIMEOUT_SECONDS ||
      input.timeoutSeconds > WATCH_URL_MAX_TIMEOUT_SECONDS
    ) {
      throw new HttpError(
        400,
        `timeoutSeconds must be between ${WATCH_URL_MIN_TIMEOUT_SECONDS} and ${WATCH_URL_MAX_TIMEOUT_SECONDS}`,
      );
    }
    wait = { timeoutMs: Math.round(input.timeoutSeconds * 1000) };
  }
  const triggerSpec: ScheduleTriggerSpec | undefined =
    wait !== undefined || input.filter !== undefined
      ? {
          ...(wait !== undefined ? { wait } : {}),
          ...(input.filter !== undefined ? { filter: input.filter } : {}),
        }
      : undefined;
  const prompt = input.note?.trim() || DEFAULT_WATCH_URL_NOTE;
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  if (input.todoId !== undefined && input.machineHub !== undefined) {
    const existing = deps.db.select().from(schedule).where(eq(schedule.todoId, input.todoId)).get();
    if (existing !== undefined) stopScriptWatchOnMachine(input.machineHub, existing);
  }
  const webhook = newWebhookToken();
  const record = createSchedule(
    deps,
    {
      teamId: input.teamId,
      createdBy: input.createdBy,
      kind: 'webhook',
      tz,
      prompt,
      ...(triggerSpec !== undefined ? { triggerSpec } : {}),
      ...(input.todoId !== undefined ? { todoId: input.todoId } : {}),
      ...(input.chiefThreadId !== undefined ? { chiefThreadId: input.chiefThreadId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    },
    { webhookToken: webhook.token },
  );
  return {
    ...record,
    ...resolveWebhookUrl(webhook.token, input.origin),
  };
}

export interface CancelWatchInput {
  readonly teamId: string;
  readonly watchId: string;
  readonly todoId?: string | undefined;
  readonly chiefThreadId?: string | undefined;
}

const WATCH_SCHEDULE_KINDS: readonly string[] = ['once', 'event', 'webhook'];

export function cancelWatch(
  deps: ScheduleDeps & { user: UserRecord; machineHub?: ScriptWatchHub | undefined },
  input: CancelWatchInput,
): { id: string; cancelled: true } {
  const watchId = input.watchId.trim();
  if (watchId === '') {
    throw new HttpError(400, 'watchId must be a non-empty string');
  }
  const row = deps.db.select().from(schedule).where(eq(schedule.id, watchId)).get();
  if (!row || row.teamId !== input.teamId || !WATCH_SCHEDULE_KINDS.includes(row.kind)) {
    throw new HttpError(404, `watch ${watchId} not found`);
  }
  if (input.todoId !== undefined && row.todoId !== input.todoId) {
    throw new HttpError(403, 'cannot cancel a watch owned by another task');
  }
  if (
    input.chiefThreadId !== undefined &&
    row.chiefThreadId !== null &&
    row.chiefThreadId !== input.chiefThreadId
  ) {
    throw new HttpError(403, 'cannot cancel a watch owned by another thread');
  }
  stopScriptWatchOnMachine(deps.machineHub, row);
  if (!deleteSchedule(deps, watchId, input.teamId)) {
    throw new HttpError(404, `watch ${watchId} not found`);
  }
  return { id: watchId, cancelled: true };
}
