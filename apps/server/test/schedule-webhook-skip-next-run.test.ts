import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { automationRun, chiefThread, project, schedule, team } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { fireScheduleWebhook } from '../src/services/schedules/schedule-webhook.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { TeamStreamHub } from '../src/services/system/events.js';

function setupBase() {
  const db = openMemoryDb();
  const hub = new TeamStreamHub();
  const now = Date.now();
  db.insert(team).values({ id: 'team-1', name: 'Team 1', createdAt: now }).run();
  db.insert(project).values({ id: 'proj-1', name: 'Proj 1', teamId: 'team-1' }).run();
  db.insert(chiefThread)
    .values({
      id: 'thread-1',
      chiefId: 'chief-1',
      userId: 'user-1',
      teamId: 'team-1',
      projectId: 'proj-1',
      title: 'T1',
      createdAt: now,
      updatedAt: now,
      sessionId: 'sess-1',
      sessionOpenedAt: now,
    })
    .run();
  return { db, hub, now };
}

describe('scheduler admission skip clears non-recurring nextRunAt', () => {
  test('webhook schedule skipped by precheck clears nextRunAt and does not loop duplicate runs', async () => {
    const { db, hub, now } = setupBase();
    const token = 'wh-secret-token-5842';
    db.insert(schedule)
      .values({
        id: 'sched-wh-5842',
        teamId: 'team-1',
        projectId: 'proj-1',
        chiefThreadId: 'thread-1',
        createdBy: 'user-1',
        kind: 'webhook',
        prompt: 'check webhook',
        tz: 'UTC',
        enabled: true,
        nextRunAt: null,
        webhookTokenHash: sha256Hex(token),
        precheckCommand: 'exit 1',
        createdAt: now,
      })
      .run();

    const wh = fireScheduleWebhook({ db, hub }, token, 'del-1', { payload: { event: 'ping' } });
    expect(wh.result).toBe('fired');

    const scheduler = createScheduler({ db, hub } as never, { tickMs: 60_000 });
    await scheduler.tick();
    const afterTick1 = db.select().from(schedule).where(eq(schedule.id, 'sched-wh-5842')).get();
    expect(afterTick1?.nextRunAt).toBeNull();
    expect(afterTick1?.enabled).toBe(true);

    await scheduler.tick();
    await scheduler.tick();

    const runs = db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, 'sched-wh-5842'))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('skipped_precheck');
    expect(runs[0]?.triggerKind).toBe('webhook');
  });

  test('event schedule skipped by precheck clears nextRunAt and stays enabled without duplicate loop', async () => {
    const { db, hub, now } = setupBase();
    db.insert(schedule)
      .values({
        id: 'sched-ev-5842',
        teamId: 'team-1',
        projectId: 'proj-1',
        chiefThreadId: 'thread-1',
        createdBy: 'user-1',
        kind: 'event',
        prompt: 'check event',
        tz: 'UTC',
        enabled: true,
        nextRunAt: now - 1000,
        lastTriggerKey: 'evt-5842',
        precheckCommand: 'exit 1',
        createdAt: now - 5000,
      })
      .run();

    const scheduler = createScheduler({ db, hub } as never, { tickMs: 60_000 });
    await scheduler.tick();
    const afterTick1 = db.select().from(schedule).where(eq(schedule.id, 'sched-ev-5842')).get();
    expect(afterTick1?.nextRunAt).toBeNull();
    expect(afterTick1?.enabled).toBe(true);

    await scheduler.tick();
    await scheduler.tick();

    const runs = db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, 'sched-ev-5842'))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('skipped_precheck');
    expect(runs[0]?.triggerKind).toBe('event');
  });
});
