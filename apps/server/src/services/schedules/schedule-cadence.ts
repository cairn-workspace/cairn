import type { ScheduleKind, StepKind } from '@cairn/shared';
import { Cron } from 'croner';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import { chief, type schedule } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import type { VapidKeys } from '../notifications/push.js';
import type { TeamStreamHub } from '../system/events.js';
import { clearManualTriggerKeySql, MANUAL_TRIGGER_KEY_PREFIX } from './automation-pipeline.js';

export { clearManualTriggerKeySql, MANUAL_TRIGGER_KEY_PREFIX };

export interface ScheduleDeps extends CommitEffects {
  db: Db;
  hub: TeamStreamHub;
  vapidKeys?: VapidKeys | null;
}

export type ScheduleRow = typeof schedule.$inferSelect;

export type ScheduledStepRef = {
  id: string;
  buildId: string;
  kind: StepKind;
};

export const WORKER_SCHEDULE_MIN_INTERVAL_MS = 60_000;

export function isWorkerSchedule(createdBy: string): boolean {
  return createdBy.startsWith('worker:');
}

export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function ownerTimeZone(db: Db, teamId: string): string {
  const row = db.select({ tz: chief.tz }).from(chief).where(eq(chief.teamId, teamId)).get();
  return row?.tz != null && isValidTimezone(row.tz) ? row.tz : serverTimezone();
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return true;
  } catch {
    return false;
  }
}

export function assertValidTimezone(tz: string): void {
  if (!isValidTimezone(tz)) throw new HttpError(400, 'invalid schedule timezone');
}

export function wallClockParts(
  atMs: number,
  tz: string,
): { minute: number; hour: number; dow: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    minute: 'numeric',
    hour: 'numeric',
    hour12: false,
    weekday: 'short',
  }).formatToParts(new Date(atMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '0';
  const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = Number.parseInt(get('hour'), 10) % 24;
  return { minute: Number.parseInt(get('minute'), 10), hour, dow: DOW[get('weekday')] ?? 0 };
}

export function isTriggerKind(kind: ScheduleKind): kind is 'event' | 'webhook' {
  return kind === 'event' || kind === 'webhook';
}

export function isRecurring(
  kind: ScheduleKind,
): kind is Exclude<ScheduleKind, 'once' | 'event' | 'webhook'> {
  return kind !== 'once' && !isTriggerKind(kind);
}

export function cronExpressionFor(
  kind: ScheduleKind,
  atMs: number | null,
  tz: string,
  cron: string | null = null,
): string | null {
  if (!isRecurring(kind)) return null;
  if (kind === 'cron') return cron;
  if (atMs === null) throw new HttpError(400, 'missing schedule anchor');
  const { minute, hour, dow } = wallClockParts(atMs, tz);
  switch (kind) {
    case 'hourly':
      return `${minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekly':
      return `${minute} ${hour} * * ${dow}`;
  }
}

function parseCronJob(expr: string, tz: string): Cron {
  if (!isValidTimezone(tz)) {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
  try {
    return new Cron(expr, { timezone: tz, paused: true });
  } catch {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
}

export function computeNextRunAt(
  kind: ScheduleKind,
  atMs: number | null,
  tz: string,
  fromMs: number,
  cron: string | null = null,
): number {
  if (!isRecurring(kind)) {
    if (atMs === null) throw new HttpError(400, 'missing schedule anchor');
    return atMs;
  }
  const expr = cronExpressionFor(kind, atMs, tz, cron);
  if (expr === null) throw new HttpError(400, 'missing schedule cron expression');
  const next = parseCronJob(expr, tz).nextRun(new Date(fromMs));
  if (next === null) {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
  return next.getTime();
}

export function parseThreadCadence(
  cadence: string,
  fromMs = nowMs(),
): { kind: 'once'; at: number } | { kind: 'cron'; cron: string; at: null } {
  const relative = /^in ([1-9]\d*) (seconds?|minutes?|hours?|days?)$/.exec(cadence);
  if (relative) {
    const units: Record<string, number> = {
      second: 1000,
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
    };
    const unit = relative[2]?.replace(/s$/, '') ?? '';
    const at = fromMs + Number(relative[1]) * (units[unit] ?? 0);
    if (!Number.isSafeInteger(at) || at > 8_640_000_000_000_000) {
      throw new HttpError(400, 'invalid schedule delay');
    }
    assertWorkerScheduleInterval({ kind: 'once', at, tz: serverTimezone(), cron: null }, fromMs);
    return { kind: 'once', at };
  }
  if (cadence.startsWith('at ')) {
    const timestamp = cadence.slice(3);
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      timestamp,
    )
      ? Date.parse(timestamp)
      : Number.NaN;
    const wallClock = Date.parse(`${timestamp.slice(0, 19)}Z`);
    if (
      !Number.isSafeInteger(at) ||
      at <= fromMs ||
      !Number.isSafeInteger(wallClock) ||
      new Date(wallClock).toISOString().slice(0, 19) !== timestamp.slice(0, 19)
    ) {
      throw new HttpError(400, 'invalid schedule timestamp: expected a future ISO timestamp');
    }
    assertWorkerScheduleInterval({ kind: 'once', at, tz: serverTimezone(), cron: null }, fromMs);
    return { kind: 'once', at };
  }
  if (cadence.split(/\s+/).length !== 5) {
    throw new HttpError(
      400,
      'invalid schedule cadence: expected a delay, ISO timestamp or five-field cron',
    );
  }
  assertWorkerScheduleInterval(
    { kind: 'cron', at: null, tz: serverTimezone(), cron: cadence },
    fromMs,
  );
  return { kind: 'cron', cron: cadence, at: null };
}

export function assertWorkerScheduleInterval(
  cadence: Pick<ScheduleRow, 'kind' | 'at' | 'tz' | 'cron'>,
  fromMs: number,
  checkOnce = true,
): void {
  const first = computeNextRunAt(cadence.kind, cadence.at, cadence.tz, fromMs, cadence.cron);
  if (cadence.kind === 'once') {
    if (checkOnce && first - fromMs < WORKER_SCHEDULE_MIN_INTERVAL_MS) {
      throw new HttpError(400, 'worker schedules require an interval of at least 1 minute');
    }
    return;
  }
  const expression = cronExpressionFor(cadence.kind, cadence.at, cadence.tz, cadence.cron);
  if (expression === null) throw new HttpError(400, 'missing schedule cron expression');
  const dayMs = 24 * 60 * 60_000;
  const job = parseCronJob(expression, cadence.tz);
  const firstFire = job.nextRun(new Date(first - dayMs));
  if (firstFire === null) {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
  let previous = firstFire.getTime();
  while (previous <= first + dayMs) {
    const nextFire = job.nextRun(new Date(previous));
    if (nextFire === null) break;
    const next = nextFire.getTime();
    if (next - previous < WORKER_SCHEDULE_MIN_INTERVAL_MS) {
      throw new HttpError(400, 'worker schedules require an interval of at least 1 minute');
    }
    previous = next;
  }
}
