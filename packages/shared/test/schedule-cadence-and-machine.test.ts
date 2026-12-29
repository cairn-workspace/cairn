import { describe, expect, test } from 'vitest';
import {
  createScheduleBodySchema,
  scheduleRecordSchema,
  updateScheduleBodySchema,
} from '../src/protocol/schedule.js';

describe('schedule 5-minute cadence minimum and optional machineId (#7915)', () => {
  test('accepts 5/10/15/30 minute cron cadences and rejects intervals below 5 minutes', () => {
    for (const cron of [
      '*/5 * * * *',
      '*/10 * * * *',
      '*/15 * * * *',
      '*/30 * * * *',
      '*/5 * * * 1-5',
    ]) {
      const parsed = createScheduleBodySchema.safeParse({
        chiefThreadId: 'thread-1',
        kind: 'cron',
        cron,
        prompt: 'Check status',
      });
      expect(parsed.success, cron).toBe(true);
    }

    for (const cron of [
      '* * * * *',
      '*/1 * * * *',
      '*/2 * * * *',
      '*/4 * * * *',
      '0,3 * * * *',
      '0,59 * * * *',
    ]) {
      const created = createScheduleBodySchema.safeParse({
        chiefThreadId: 'thread-1',
        kind: 'cron',
        cron,
        prompt: 'Too fast',
      });
      expect(created.success, `create ${cron}`).toBe(false);

      const updated = updateScheduleBodySchema.safeParse({
        kind: 'cron',
        cron,
      });
      expect(updated.success, `update ${cron}`).toBe(false);
    }
  });

  test('accepts optional machineId (null or string) in create/update schemas and scheduleRecordSchema', () => {
    const withAuto = createScheduleBodySchema.parse({
      chiefThreadId: 'thread-1',
      kind: 'cron',
      cron: '*/15 * * * *',
      prompt: 'Auto machine',
      machineId: null,
    });
    expect(withAuto.machineId).toBeNull();

    const withExplicit = createScheduleBodySchema.parse({
      chiefThreadId: 'thread-1',
      kind: 'cron',
      cron: '*/15 * * * *',
      prompt: 'Pinned machine',
      machineId: 'machine-mac-1',
    });
    expect(withExplicit.machineId).toBe('machine-mac-1');

    const updated = updateScheduleBodySchema.parse({
      kind: 'cron',
      cron: '*/10 * * * *',
      machineId: 'machine-mac-2',
    });
    expect(updated.machineId).toBe('machine-mac-2');

    expect('machineId' in scheduleRecordSchema.shape).toBe(true);
  });
});
