import { describe, expect, test } from 'vitest';
import {
  AUTOMATION_TRIGGER_BLOCK_TYPE,
  automationTriggerRule,
  buildAutomationTriggerMessageContent,
  createScheduleBodySchema,
  extractAutomationTrigger,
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

describe('automation trigger helpers', () => {
  test('automationTriggerRule formats cron, webhook, event, once, and fallback kinds', () => {
    expect(automationTriggerRule({ kind: 'cron', cron: ' 0 9 * * 1-5 ' })).toBe('0 9 * * 1-5');
    expect(automationTriggerRule({ kind: 'cron', cron: '   ' })).toBe('cron');
    expect(automationTriggerRule({ kind: 'webhook' })).toBe('Webhook');
    expect(automationTriggerRule({ kind: 'event' })).toBe('Event');
    expect(automationTriggerRule({ kind: 'once' })).toBe('One-time');
    expect(automationTriggerRule({ kind: 'custom' })).toBe('custom');
  });

  test('buildAutomationTriggerMessageContent includes optional triggerKind only when defined', () => {
    const withKind = buildAutomationTriggerMessageContent({
      scheduleId: 'sched-1',
      name: 'Daily digest',
      rule: '0 9 * * 1-5',
      triggerKind: 'schedule',
      prompt: 'Run report',
    });
    expect(withKind[0]).toEqual({
      type: AUTOMATION_TRIGGER_BLOCK_TYPE,
      scheduleId: 'sched-1',
      name: 'Daily digest',
      rule: '0 9 * * 1-5',
      triggerKind: 'schedule',
    });
    expect(withKind[1]).toEqual({ type: 'text', text: 'Run report' });

    const withoutKind = buildAutomationTriggerMessageContent({
      scheduleId: 'sched-2',
      name: 'One-off',
      rule: 'One-time',
      prompt: 'Check build',
    });
    expect('triggerKind' in withoutKind[0]).toBe(false);
  });

  test('extractAutomationTrigger parses array, object, and JSON-string payloads and ignores non-matching inputs', () => {
    const block = {
      type: AUTOMATION_TRIGGER_BLOCK_TYPE,
      scheduleId: 'sched-3',
      name: 'Nightly',
      rule: '0 2 * * *',
    };
    expect(extractAutomationTrigger([null, 'skip', { type: 'text', text: 'hi' }, block])).toEqual(
      block,
    );
    expect(extractAutomationTrigger(JSON.stringify([block, { type: 'text', text: 'x' }]))).toEqual(
      block,
    );
    expect(extractAutomationTrigger(JSON.stringify(block))).toEqual(block);
    expect(extractAutomationTrigger('plain user message')).toBeNull();
    expect(extractAutomationTrigger('[not valid json')).toBeNull();
    expect(extractAutomationTrigger(null)).toBeNull();
  });
});
