import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { executeAutomationsTool } from '../src/services/schedules/automations-tool.js';
import { createSchedule, updateSchedule } from '../src/services/schedules/schedules.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupWorld() {
  const s = bootServer();
  const deps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
  };
  disposables.push(() => s.dispose());
  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadRow = coordinatorThreadRow(s.svc, chiefRow);
  return { s, deps, threadRow, chiefRow };
}

async function automations(
  s: ReturnType<typeof bootServer>,
  threadId: string,
  params: Record<string, unknown>,
) {
  return executeAutomationsTool({ db: s.db, hub: s.svc.hub, user: s.user }, params, {
    teamId: s.team.id,
    createdBy: s.user.id,
    currentThreadId: threadId,
  }) as Record<string, unknown>;
}

describe('a one-off reminder keeps the minute the user asked for', () => {
  test('the Coordinator schedules 13:47 and an edit from the 定时 page saves it again', async () => {
    const { s, deps, threadRow } = setupWorld();
    const at = Date.UTC(2026, 10, 29, 5, 47, 0);
    const created = (await automations(s, threadRow.id, {
      action: 'create',
      target: { currentThread: true },
      trigger: { kind: 'once', at, tz: 'Asia/Shanghai' },
      prompt: '提醒 xmon 13:47 该去倒杯水喝啦',
    })) as { id: string; at: number };

    expect(created.at).toBe(at);

    const updated = updateSchedule(deps, created.id, {
      teamId: s.team.id,
      kind: 'once',
      at: at + 60_000,
      tz: 'Asia/Shanghai',
      prompt: '提醒 xmon 13:48 该去倒杯水喝啦',
    });

    expect(updated?.record.at).toBe(at + 60_000);

    const direct = createSchedule(deps, {
      teamId: s.team.id,
      chiefThreadId: threadRow.id,
      kind: 'once',
      at: Date.UTC(2026, 10, 29, 5, 37, 0),
      tz: 'Asia/Shanghai',
      prompt: '提醒 xmon 13:37 该去倒杯水喝啦',
      createdBy: s.user.id,
    });
    expect(direct.at).toBe(Date.UTC(2026, 10, 29, 5, 37, 0));
  });
});

describe('the Coordinator names times as the clock reads where the user is', () => {
  test('a daily brief at 8 fires at 08:00 in the user timezone, and a wake at 15:30 wakes then', async () => {
    const { s, threadRow, chiefRow } = setupWorld();
    s.db.update(chief).set({ tz: 'Asia/Shanghai' }).where(eq(chief.id, chiefRow.id)).run();
    const daily = (await automations(s, threadRow.id, {
      action: 'create',
      target: { currentThread: true },
      trigger: {
        kind: 'daily',
        at: Date.parse('2026-12-05T08:00:00+08:00'),
        tz: 'Asia/Shanghai',
      },
      prompt: 'Write the daily brief.',
    })) as { cron: string; tz: string };
    expect(daily).toMatchObject({ cron: '0 8 * * *', tz: 'Asia/Shanghai' });

    // The old `set_wake` tool was retired; a one-shot automation is the
    // remaining way for the Coordinator to wake at a local wall-clock time.
    const wake = (await automations(s, threadRow.id, {
      action: 'create',
      target: { currentThread: true },
      trigger: {
        kind: 'once',
        at: Date.parse('2026-12-05T15:30:00+08:00'),
        tz: 'Asia/Shanghai',
      },
      prompt: 'check',
    })) as { at: number };
    expect(wake.at).toBe(Date.UTC(2026, 11, 5, 7, 30, 0));

    await expect(
      automations(s, threadRow.id, {
        action: 'create',
        target: { currentThread: true },
        trigger: { kind: 'daily', at: '2026-12-05 08:00', tz: 'Asia/Shanghai' },
        prompt: 'Write the daily brief.',
      }),
    ).rejects.toThrow();
  });
});
