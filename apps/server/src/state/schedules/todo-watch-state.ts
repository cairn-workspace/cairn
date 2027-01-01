import type { PrSubscriptionEvent, ScheduleTriggerSpec, TodoActiveWatch } from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { schedule } from '../../db/schema.js';

export interface PrWatchTarget {
  readonly prNumber: number;
  readonly repo?: string;
  readonly events: readonly PrSubscriptionEvent[];
  readonly headSha?: string;
}

const DEFAULT_PR_EVENTS: readonly PrSubscriptionEvent[] = ['merged'];

export function extractPrWatchTarget(
  spec: ScheduleTriggerSpec | null | undefined,
): PrWatchTarget | null {
  if (spec == null) return null;
  if (spec.prSubscription !== undefined) {
    const sub = spec.prSubscription;
    return {
      prNumber: sub.prNumber,
      ...(sub.repo !== undefined && sub.repo.trim() !== '' ? { repo: sub.repo.trim() } : {}),
      events: sub.events.length > 0 ? sub.events : DEFAULT_PR_EVENTS,
      ...(sub.headSha !== undefined && sub.headSha.trim() !== ''
        ? { headSha: sub.headSha.trim() }
        : {}),
    };
  }
  if (spec.topic === 'github.pull_request' && Array.isArray(spec.filter?.all)) {
    let prNumber: number | null = null;
    let repo: string | undefined;
    let checksMerged = false;
    for (const clause of spec.filter.all) {
      if (clause.path === 'pull_request.number' && typeof clause.equals === 'number') {
        if (Number.isInteger(clause.equals) && clause.equals > 0) prNumber = clause.equals;
      } else if (clause.path === 'repository.full_name' && typeof clause.equals === 'string') {
        const trimmed = clause.equals.trim();
        if (trimmed !== '') repo = trimmed;
      } else if (clause.path === 'pull_request.merged' && clause.equals === true) {
        checksMerged = true;
      }
    }
    if (prNumber !== null && checksMerged) {
      return {
        prNumber,
        ...(repo !== undefined ? { repo } : {}),
        events: DEFAULT_PR_EVENTS,
      };
    }
  }
  return null;
}

export function activeWatchOfScheduleRow(
  row: Pick<
    typeof schedule.$inferSelect,
    'id' | 'kind' | 'cron' | 'nextRunAt' | 'triggerSpec' | 'enabled' | 'pausedReason'
  >,
): TodoActiveWatch | null {
  if (!row.enabled || row.pausedReason !== null) return null;
  if (row.kind === 'event') {
    const pr = extractPrWatchTarget(row.triggerSpec);
    if (pr !== null) {
      return {
        id: row.id,
        kind: 'pr',
        nextRunAt: row.nextRunAt,
        prNumber: pr.prNumber,
        ...(pr.repo !== undefined ? { repo: pr.repo } : {}),
        events: [...pr.events],
      };
    }
    if (row.triggerSpec?.scriptProbe !== undefined) {
      return { id: row.id, kind: 'script', nextRunAt: row.nextRunAt };
    }
    return null;
  }
  if (row.kind === 'webhook') {
    return { id: row.id, kind: 'webhook', nextRunAt: row.nextRunAt };
  }
  if (row.kind === 'once') {
    return { id: row.id, kind: 'timer', nextRunAt: row.nextRunAt };
  }
  return { id: row.id, kind: 'recurring', nextRunAt: row.nextRunAt, cron: row.cron };
}

const SQLITE_IN_CHUNK_SIZE = 500;

export function readActiveTodoWatches(
  db: Db,
  todoIds: readonly string[],
): Map<string, TodoActiveWatch> {
  const uniqueIds = [...new Set(todoIds.filter((id) => id !== ''))];
  const out = new Map<string, TodoActiveWatch>();
  if (uniqueIds.length === 0) return out;
  for (let offset = 0; offset < uniqueIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const rows = db
      .select({
        id: schedule.id,
        todoId: schedule.todoId,
        kind: schedule.kind,
        cron: schedule.cron,
        nextRunAt: schedule.nextRunAt,
        triggerSpec: schedule.triggerSpec,
        enabled: schedule.enabled,
        pausedReason: schedule.pausedReason,
      })
      .from(schedule)
      .where(
        and(
          inArray(schedule.todoId, chunk),
          eq(schedule.enabled, true),
          isNull(schedule.pausedReason),
        ),
      )
      .all();
    for (const row of rows) {
      if (row.todoId === null) continue;
      const watch = activeWatchOfScheduleRow(row);
      if (watch !== null) out.set(row.todoId, watch);
    }
  }
  return out;
}

export function hasActiveTodoWatch(db: Db, todoId: string): boolean {
  return readActiveTodoWatches(db, [todoId]).has(todoId);
}

export function formatActiveWatchSummary(watch: TodoActiveWatch): string {
  switch (watch.kind) {
    case 'pr': {
      const label = watch.repo ? `${watch.repo}#${watch.prNumber}` : `PR #${watch.prNumber}`;
      const events = watch.events?.length ? ` (${watch.events.join(', ')})` : '';
      return `${label}${events}`;
    }
    case 'timer':
      return watch.nextRunAt !== null
        ? `timer due at ${new Date(watch.nextRunAt).toISOString()}`
        : 'timer';
    case 'recurring':
      return watch.cron ? `recurring (${watch.cron})` : 'recurring poll';
    case 'webhook':
      return watch.nextRunAt !== null
        ? `webhook (timeout ${new Date(watch.nextRunAt).toISOString()})`
        : 'webhook';
    case 'script':
      return watch.nextRunAt !== null
        ? `script probe (timeout ${new Date(watch.nextRunAt).toISOString()})`
        : 'script probe';
  }
}
