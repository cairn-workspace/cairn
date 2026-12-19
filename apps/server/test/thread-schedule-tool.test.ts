import { CHIEF_REMOTE_TOOLS, WORKER_REMOTE_TOOLS, WORKER_REMOTE_TOOLS_GITHUB } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { assertWorkerScheduleInterval } from '../src/services/schedules/schedules.js';

describe('worker thread schedule tools', () => {
  test('both worker tool lists advertise the consolidated automations tool without scope parameters', () => {
    for (const tools of [WORKER_REMOTE_TOOLS, WORKER_REMOTE_TOOLS_GITHUB]) {
      const tool = tools.find((tool) => tool.name === 'automations');
      expect(tool, 'automations').toBeDefined();
      expect(JSON.stringify(tool?.parameters)).not.toMatch(/todoId|teamId/);
      expect(tool?.parameters).toMatchObject({
        type: 'object',
        required: ['action'],
      });
      expect(tool?.replaySafe === true).toBe(false);
      for (const retired of [
        'schedule_create',
        'get_schedule',
        'schedule_update',
        'schedule_pause',
        'schedule_clear',
      ])
        expect(tools.find((candidate) => candidate.name === retired)).toBeUndefined();
    }
  });

  test('the Coordinator automations tool exposes the full management surface', () => {
    const description = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'automations')?.description;
    expect(description).toContain('schedules');
    expect(description).toContain('list/get/create/update/pause/resume/delete/run_now/runs');
  });

  test('worker automations describes current-scope targeting and one-shot waits', () => {
    for (const tools of [WORKER_REMOTE_TOOLS, WORKER_REMOTE_TOOLS_GITHUB]) {
      const description = tools.find((tool) => tool.name === 'automations')?.description;
      expect(description).toContain('target.currentThread');
      expect(description).toContain('waitTimeoutMs');
      expect(description).toContain('trigger.kind');
    }
  });
});

describe('worker cron minimum across the daily cycle', () => {
  test.each(['2026-10-31T08:03:00Z', '2026-10-31T08:06:00Z'])(
    'accepts one-minute cadences independently of creation time %s',
    (now) => {
      for (const cron of ['*/1 * * * *', '0,1 * * * *', '0,5 * * * *', '0,55 0,23 * * *']) {
        expect(() =>
          assertWorkerScheduleInterval(
            { kind: 'cron', at: null, tz: 'UTC', cron },
            Date.parse(now),
          ),
        ).not.toThrow();
      }
    },
  );

  test.each(['*/15 * * * *', '0,15 0 1 * *', '0 0 * * *', '0,55 0,23 * * 1'])(
    'accepts safe daily and sparse calendar gaps: %s',
    (cron) => {
      for (const now of ['2026-10-31T08:03:00Z', '2026-10-31T08:06:00Z']) {
        expect(() =>
          assertWorkerScheduleInterval(
            { kind: 'cron', at: null, tz: 'UTC', cron },
            Date.parse(now),
          ),
        ).not.toThrow();
      }
    },
  );
});
