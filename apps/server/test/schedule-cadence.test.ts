import { describe, expect, it } from 'vitest';
import {
  assertValidTimezone,
  assertWorkerScheduleInterval,
  computeNextRunAt,
  cronExpressionFor,
  isRecurring,
  isTriggerKind,
  isValidTimezone,
  isWorkerSchedule,
  serverTimezone,
  WORKER_SCHEDULE_MIN_INTERVAL_MS,
  wallClockParts,
} from '../src/services/schedules/schedule-cadence.js';

describe('schedule-cadence', () => {
  const anchorMs = Date.UTC(2026, 5, 15, 14, 30, 0);

  it('classifies worker schedules, trigger kinds, and recurring kinds', () => {
    expect(WORKER_SCHEDULE_MIN_INTERVAL_MS).toBe(60_000);
    expect(isWorkerSchedule('worker:123')).toBe(true);
    expect(isWorkerSchedule('user:123')).toBe(false);
    expect(isTriggerKind('event')).toBe(true);
    expect(isTriggerKind('webhook')).toBe(true);
    expect(isTriggerKind('daily')).toBe(false);
    expect(isRecurring('hourly')).toBe(true);
    expect(isRecurring('daily')).toBe(true);
    expect(isRecurring('weekly')).toBe(true);
    expect(isRecurring('cron')).toBe(true);
    expect(isRecurring('once')).toBe(false);
    expect(isRecurring('event')).toBe(false);
    expect(isRecurring('webhook')).toBe(false);
  });

  it('validates timezones and extracts wall clock parts', () => {
    expect(typeof serverTimezone()).toBe('string');
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('America/Los_Angeles')).toBe(true);
    expect(isValidTimezone('Invalid/Zone')).toBe(false);
    expect(() => assertValidTimezone('UTC')).not.toThrow();
    expect(() => assertValidTimezone('Invalid/Zone')).toThrow('invalid schedule timezone');
    expect(wallClockParts(anchorMs, 'UTC')).toEqual({ minute: 30, hour: 14, dow: 1 });
  });

  it('derives cron expressions and computes next run timestamps', () => {
    expect(cronExpressionFor('once', anchorMs, 'UTC')).toBeNull();
    expect(cronExpressionFor('event', anchorMs, 'UTC')).toBeNull();
    expect(cronExpressionFor('cron', null, 'UTC', '0 9 * * 1')).toBe('0 9 * * 1');
    expect(cronExpressionFor('hourly', anchorMs, 'UTC')).toBe('30 * * * *');
    expect(cronExpressionFor('daily', anchorMs, 'UTC')).toBe('30 14 * * *');
    expect(cronExpressionFor('weekly', anchorMs, 'UTC')).toBe('30 14 * * 1');
    expect(() => cronExpressionFor('daily', null, 'UTC')).toThrow('missing schedule anchor');

    expect(computeNextRunAt('once', anchorMs, 'UTC', anchorMs - 1000)).toBe(anchorMs);
    expect(() => computeNextRunAt('once', null, 'UTC', anchorMs)).toThrow(
      'missing schedule anchor',
    );
    expect(() => computeNextRunAt('cron', null, 'UTC', anchorMs, null)).toThrow(
      'missing schedule cron expression',
    );
    expect(() => computeNextRunAt('cron', null, 'Invalid/Zone', anchorMs, '0 * * * *')).toThrow(
      'invalid schedule cron expression or timezone',
    );
    expect(() => computeNextRunAt('cron', null, 'UTC', anchorMs, 'not-a-cron')).toThrow(
      'invalid schedule cron expression or timezone',
    );
    const nextHourly = computeNextRunAt('hourly', anchorMs, 'UTC', anchorMs);
    expect(nextHourly).toBe(anchorMs + 3_600_000);
  });

  it('enforces worker minimum interval', () => {
    expect(() =>
      assertWorkerScheduleInterval(
        { kind: 'once', at: anchorMs + 30_000, tz: 'UTC', cron: null },
        anchorMs,
        true,
      ),
    ).toThrow('worker schedules require an interval of at least 1 minute');
    expect(() =>
      assertWorkerScheduleInterval(
        { kind: 'once', at: anchorMs + 30_000, tz: 'UTC', cron: null },
        anchorMs,
        false,
      ),
    ).not.toThrow();
    expect(() =>
      assertWorkerScheduleInterval(
        { kind: 'cron', at: null, tz: 'UTC', cron: '*/15 * * * *' },
        anchorMs,
      ),
    ).not.toThrow();
    expect(() =>
      assertWorkerScheduleInterval(
        { kind: 'event', at: null, tz: 'UTC', cron: null },
        anchorMs,
        false,
      ),
    ).not.toThrow();
    expect(() =>
      assertWorkerScheduleInterval(
        { kind: 'webhook', at: null, tz: 'UTC', cron: null },
        anchorMs,
        false,
      ),
    ).not.toThrow();
  });
});
