import { describe, expect, it } from 'vitest';
import {
  DAILY_USAGE_MAX_DAYS,
  dailyUsageDaySchema,
  dailyUsageQuerySchema,
  dailyUsageSchema,
  dailyUsageTotal,
  localDay,
  machineOutsideUsageBodySchema,
  outsideUsageRowSchema,
} from '../src/models/daily-usage.js';

describe('daily-usage', () => {
  it('formats localDay per timezone and sums dailyUsageTotal', () => {
    const utcMidnight = Date.UTC(2027, 0, 2, 1, 30, 0);
    expect(localDay(utcMidnight, 'UTC')).toBe('2027-01-02');
    expect(localDay(utcMidnight, 'America/Los_Angeles')).toBe('2027-01-01');
    expect(localDay(utcMidnight, 'Asia/Shanghai')).toBe('2027-01-02');
    expect(dailyUsageTotal({ coordinator: 100, tasks: 250, outside: 50 })).toBe(400);
  });

  it('enforces defaults, coercion, and bounds on dailyUsageQuerySchema', () => {
    expect(dailyUsageQuerySchema.parse({})).toEqual({ days: 14, tz: 'UTC' });
    expect(dailyUsageQuerySchema.parse({ days: '30', tz: 'Asia/Tokyo' })).toEqual({
      days: 30,
      tz: 'Asia/Tokyo',
    });
    expect(dailyUsageQuerySchema.safeParse({ days: 0 }).success).toBe(false);
    expect(dailyUsageQuerySchema.safeParse({ days: DAILY_USAGE_MAX_DAYS + 1 }).success).toBe(false);
  });

  it('validates outsideUsageRowSchema, dailyUsageDaySchema, and dailyUsageSchema', () => {
    const row = outsideUsageRowSchema.parse({
      tool: 'claude',
      provider: 'anthropic',
      date: '2027-01-01',
      model: 'claude-sonnet-4',
      project: 'cairn',
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 10,
      costUsd: 0.02,
      hours: {
        '1798761600000': { input: 100, output: 50, cacheRead: 20, cacheWrite: 10 },
      },
    });
    expect(row.date).toBe('2027-01-01');
    expect(outsideUsageRowSchema.safeParse({ ...row, date: '2027/01/01' }).success).toBe(false);
    expect(outsideUsageRowSchema.safeParse({ ...row, input: -1 }).success).toBe(false);
    expect(outsideUsageRowSchema.safeParse({ ...row, costUsd: -0.01 }).success).toBe(false);

    expect(
      machineOutsideUsageBodySchema.parse({ rows: [row], reportedAt: 1000 }).rows,
    ).toHaveLength(1);

    const day = dailyUsageDaySchema.parse({
      date: '2027-01-01',
      coordinator: 10,
      tasks: 20,
      outside: 30,
      input: 40,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      models: { 'claude-sonnet-4': 60 },
      projects: { p1: 60 },
      machines: { m1: 60 },
      todos: ['t1'],
      cost: 0.05,
    });
    expect(
      dailyUsageSchema.parse({
        days: [day],
        models: [{ key: 'claude-sonnet-4', name: 'Sonnet', provider: 'anthropic' }],
        projects: [{ id: 'p1', name: 'Cairn' }],
        machines: [{ id: 'm1', name: 'Mac' }],
      }).days,
    ).toHaveLength(1);
  });
});
