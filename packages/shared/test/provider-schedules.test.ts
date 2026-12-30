import { describe, expect, test } from 'vitest';
import {
  isProviderScheduleTool,
  parseScheduleAt,
  providerScheduleRequestOf,
  providerScheduleToolKind,
} from '../src/models/provider-schedules.js';
import { CHIEF_REMOTE_TOOLS } from '../src/protocol/chief-tools.js';

const NOW = Date.UTC(2026, 10, 29, 1, 44, 0);

describe('provider scheduler tools', () => {
  test.each([
    'CronCreate',
    'ScheduleWakeup',
    'create_cron_job',
    'update_cron_job',
    'create_scheduled_task',
    'schedule_task',
    'create_reminder',
  ])('%s is a provider scheduler creation tool', (name) => {
    expect(providerScheduleToolKind(name)).toBe('create');
  });

  test.each(['CronList', 'CronDelete', 'RemoteTrigger', 'Workflow', 'list_cron_jobs'])(
    '%s is a provider scheduler management tool',
    (name) => {
      expect(providerScheduleToolKind(name)).toBe('manage');
    },
  );

  test.each(['automations', 'unschedule_todo', 'set_wake', 'schedules', 'get_current_time'])(
    '%s is Cairn schedule surface, not a provider scheduler',
    (name) => {
      expect(isProviderScheduleTool(name)).toBe(false);
    },
  );

  test('the Coordinator tool surface offers Cairn schedules and no vendor scheduler', () => {
    const names = CHIEF_REMOTE_TOOLS.map((tool) => tool.name);
    expect(names).toContain('automations');
    expect(names.filter(isProviderScheduleTool)).toEqual([]);
  });
});

describe('provider schedule parsing', () => {
  test('reads a doubao at reminder in the server timezone', () => {
    expect(
      providerScheduleRequestOf(
        'create_cron_job',
        { title: '喝水', query: '提醒我喝水', schedule_type: 'at', schedule: 'tomorrow 09:00' },
        NOW,
        'Asia/Shanghai',
      ),
    ).toEqual({
      title: '喝水',
      prompt: '提醒我喝水',
      kind: 'once',
      at: Date.UTC(2026, 10, 30, 1, 0, 0),
    });
  });

  test('reads a doubao cron schedule and keeps the expression', () => {
    expect(
      providerScheduleRequestOf(
        'create_cron_job',
        {
          title: '工作日',
          query: '每个工作日早上提醒',
          schedule_type: 'cron',
          schedule: '0 9 * * 1-5',
        },
        NOW,
        'Asia/Shanghai',
      ),
    ).toEqual({
      title: '工作日',
      prompt: '每个工作日早上提醒',
      kind: 'cron',
      cron: '0 9 * * 1-5',
    });
  });

  test('reads a relative at expression', () => {
    expect(
      providerScheduleRequestOf(
        'create_cron_job',
        { query: '休息一下', schedule: 'now + 20 minutes' },
        NOW,
        'Asia/Shanghai',
      )?.at,
    ).toBe(NOW + 20 * 60_000);
  });

  test('reads an rrule start as a one-shot instead of dropping the reminder', () => {
    expect(
      providerScheduleRequestOf(
        'create_cron_job',
        {
          query: '每天提醒',
          schedule_type: 'rrule',
          schedule: 'DTSTART:20261130T090000\nRRULE:FREQ=DAILY',
        },
        NOW,
        'Asia/Shanghai',
      ),
    ).toMatchObject({ kind: 'once', at: Date.UTC(2026, 10, 30, 1, 0, 0) });
  });

  test('reads Claude CronCreate', () => {
    expect(
      providerScheduleRequestOf(
        'CronCreate',
        { cron: '0 9 * * *', prompt: 'daily brief' },
        NOW,
        'Asia/Shanghai',
      ),
    ).toMatchObject({ kind: 'cron', cron: '0 9 * * *' });
  });

  test('reads Claude ScheduleWakeup', () => {
    expect(
      providerScheduleRequestOf(
        'ScheduleWakeup',
        { delaySeconds: 600, prompt: 'check the build' },
        NOW,
        'Asia/Shanghai',
      ),
    ).toMatchObject({ kind: 'once', at: NOW + 600_000 });
  });

  test('an unreadable time returns null instead of inventing one', () => {
    expect(
      providerScheduleRequestOf(
        'create_cron_job',
        { query: 'someday', schedule: 'when the moon is full' },
        NOW,
        'Asia/Shanghai',
      ),
    ).toBeNull();
  });

  test('a missing prompt returns null', () => {
    expect(
      providerScheduleRequestOf(
        'create_cron_job',
        { schedule_type: 'at', schedule: 'tomorrow 09:00' },
        NOW,
        'Asia/Shanghai',
      ),
    ).toBeNull();
  });
});

describe('schedule time expressions', () => {
  test('tomorrow keeps the requested clock', () => {
    expect(parseScheduleAt('tomorrow 09:00', NOW, 'Asia/Shanghai')).toBe(
      Date.UTC(2026, 10, 30, 1, 0, 0),
    );
  });

  test('a date and time use the given timezone', () => {
    expect(parseScheduleAt('2026-11-30 09:00', NOW, 'Asia/Shanghai')).toBe(
      Date.UTC(2026, 10, 30, 1, 0, 0),
    );
  });
});
