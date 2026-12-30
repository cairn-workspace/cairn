import {
  AUTOMATION_TRIGGER_BLOCK_TYPE,
  buildAutomationTriggerMessageContent,
  chiefAutomationThreadId,
  extractAutomationTrigger,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, schedule } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createScheduleRunner } from '../src/services/schedules/scheduler-fire.js';
import { createSchedule } from '../src/services/schedules/schedules.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedChiefThread(s: TestServer, id: string): string {
  const now = nowMs();
  const chiefId = `chief-${id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      title: 'Coordinator',
      activeRun: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  return id;
}

describe('automation trigger metadata on scheduled messages', () => {
  test('extractAutomationTrigger parses structured trigger blocks and ignores plain text', () => {
    expect(extractAutomationTrigger('Hello world')).toBeNull();
    const content = buildAutomationTriggerMessageContent({
      scheduleId: 'sched-1',
      name: 'Daily CI digest',
      rule: '0 9 * * 1-5',
      triggerKind: 'schedule',
      prompt: 'Daily CI digest\nCheck red builds',
    });
    const extracted = extractAutomationTrigger(content);
    expect(extracted).toEqual({
      type: AUTOMATION_TRIGGER_BLOCK_TYPE,
      scheduleId: 'sched-1',
      name: 'Daily CI digest',
      rule: '0 9 * * 1-5',
      triggerKind: 'schedule',
    });
  });

  test('firing a chief schedule records automation_trigger metadata on chiefMessage', async () => {
    const s = boot();
    const threadId = seedChiefThread(s, 'chief-main-trigger');
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'cron',
      cron: '0 9 * * 1-5',
      tz: 'UTC',
      prompt: 'Daily CI digest\nCheck failing workflows',
      createdBy: s.user.id,
    });
    const now = nowMs();
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1000 })
      .where(eq(schedule.id, created.id))
      .run();
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row).toBeDefined();

    const runner = createScheduleRunner(s.svc);
    await runner.runSchedule(row!, now);

    const runThreadId = chiefAutomationThreadId(created.id);
    const msgs = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, runThreadId))
      .all();
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    const trigger = extractAutomationTrigger(msgs[0]!.content);
    expect(trigger).toEqual({
      type: AUTOMATION_TRIGGER_BLOCK_TYPE,
      scheduleId: created.id,
      name: 'Daily CI digest',
      rule: '0 9 * * 1-5',
      triggerKind: 'schedule',
    });
  });
});
