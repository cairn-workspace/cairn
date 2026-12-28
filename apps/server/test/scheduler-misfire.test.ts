import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { schedule as scheduleTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { MISFIRE_COALESCE_WINDOW_MS } from '../src/services/schedules/scheduler-fire.js';
import { setScheduleEnabled } from '../src/services/schedules/schedules.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  const machineId = insertMachine(s);
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  servers.push(s);
  return { ...s, machineId };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupScheduledTodo(cron = '0 * * * *') {
  const s = boot();
  const projectId = await postProject(s.app, 'misfire-proj', {
    localPath: '/tmp/cairn-misfire-test',
  });
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Misfire test todo',
    spec: 'check',
  });
  const todoDoc = (await todoRes.json()) as { id: string };
  seedTaskModel(s);

  const schedRes = await req(s.app, 'POST', '/api/schedules', {
    todoId: todoDoc.id,
    kind: 'cron',
    cron,
    tz: 'UTC',
    prompt: 'hourly check',
  });
  expect(schedRes.status).toBe(201);
  const schedDoc = (await schedRes.json()) as { id: string };

  const scheduler = createScheduler(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
    { tickMs: 60_000 },
  );
  return { ...s, projectId, todoDoc, schedDoc, scheduler };
}

describe('P2-6 scheduler 12h misfire coalescing & re-enable reset', () => {
  test('overdue <= 12h executes a single coalesced catch-up and advances nextRunAt to future cron slot', async () => {
    const h = await setupScheduledTodo('0 * * * *');
    const baseHour = Date.UTC(2026, 11, 9, 10, 0, 0);
    // Schedule was due 3.5 hours ago (within 12h window)
    const wakeNow = baseHour + 3 * 60 * 60_000 + 30 * 60_000;
    h.db
      .update(scheduleTable)
      .set({ createdAt: baseHour - 60_000, nextRunAt: baseHour })
      .where(eq(scheduleTable.id, h.schedDoc.id))
      .run();

    await h.scheduler.tick(wakeNow);

    const row = h.db.select().from(scheduleTable).where(eq(scheduleTable.id, h.schedDoc.id)).get();
    expect(row?.lastRunStatus).toBe('started');
    expect(row?.lastRunAt).toBe(wakeNow);
    // Next slot after 13:30 UTC is 14:00 UTC
    expect(row?.nextRunAt).toBe(Date.UTC(2026, 11, 9, 14, 0, 0));
  });

  test('overdue > 12h records skipped_expired without executing and advances nextRunAt to future cron slot', async () => {
    const h = await setupScheduledTodo('0 * * * *');
    const baseHour = Date.UTC(2026, 11, 9, 0, 0, 0);
    // Overdue by 13 hours (> 12h)
    const wakeNow = baseHour + MISFIRE_COALESCE_WINDOW_MS + 60 * 60_000;
    h.db
      .update(scheduleTable)
      .set({ createdAt: baseHour - 60_000, nextRunAt: baseHour })
      .where(eq(scheduleTable.id, h.schedDoc.id))
      .run();

    await h.scheduler.tick(wakeNow);

    const row = h.db.select().from(scheduleTable).where(eq(scheduleTable.id, h.schedDoc.id)).get();
    expect(row?.lastRunStatus).toBe('skipped_expired');
    expect(row?.lastRunAt).toBeNull();
    // Next slot after 13:00 UTC is 14:00 UTC
    expect(row?.nextRunAt).toBe(Date.UTC(2026, 11, 9, 14, 0, 0));
  });

  test('re-enabling a disabled/paused schedule resets nextRunAt to the next future cron slot', async () => {
    const h = await setupScheduledTodo('0 * * * *');
    const staleDue = Date.UTC(2026, 11, 8, 5, 0, 0);
    const reenableNow = Date.UTC(2026, 11, 9, 10, 15, 0);
    h.db
      .update(scheduleTable)
      .set({
        enabled: false,
        pausedReason: 'paused for maintenance',
        nextRunAt: staleDue,
      })
      .where(eq(scheduleTable.id, h.schedDoc.id))
      .run();

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(reenableNow);
    const updated = setScheduleEnabled(h.svc, h.schedDoc.id, { enabled: true }, h.team.id);
    nowSpy.mockRestore();
    expect(updated?.enabled).toBe(true);
    expect(updated?.pausedReason).toBeNull();
    expect(updated?.nextRunAt).toBe(Date.UTC(2026, 11, 9, 11, 0, 0));
  });

  test('PATCH enabled=false then true on a past one-shot schedule sets nextRunAt=null and does not fire on tick', async () => {
    const h = boot();
    const projectId = await postProject(h.app, 'once-reenable-proj', {
      localPath: '/tmp/cairn-once-reenable-test',
    });
    const todoRes = await req(h.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Past once-schedule todo',
      spec: 'check',
    });
    const todoDoc = (await todoRes.json()) as { id: string };
    seedTaskModel(h);

    const now = Date.now();
    const schedRes = await req(h.app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'once',
      at: now + 60 * 60_000,
      tz: 'UTC',
      prompt: 'one-shot reminder',
    });
    expect(schedRes.status).toBe(201);
    const schedDoc = (await schedRes.json()) as { id: string };

    // Move the one-shot timestamp to 1 hour in the past.
    const pastAt = now - 60 * 60_000;
    h.db
      .update(scheduleTable)
      .set({ at: pastAt, nextRunAt: pastAt })
      .where(eq(scheduleTable.id, schedDoc.id))
      .run();

    const disableRes = await req(h.app, 'PATCH', `/api/schedules/${schedDoc.id}`, {
      enabled: false,
    });
    expect(disableRes.status).toBe(200);

    const enableRes = await req(h.app, 'PATCH', `/api/schedules/${schedDoc.id}`, {
      enabled: true,
    });
    expect(enableRes.status).toBe(200);
    const enabledBody = (await enableRes.json()) as { enabled: boolean; nextRunAt: number | null };
    expect(enabledBody.enabled).toBe(true);
    expect(enabledBody.nextRunAt).toBeNull();

    const scheduler = createScheduler(
      { ...h.svc, oarWorkers: () => oarWorkerDispatchOf(h.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(Date.now());

    const row = h.db.select().from(scheduleTable).where(eq(scheduleTable.id, schedDoc.id)).get();
    expect(row?.nextRunAt).toBeNull();
    expect(row?.lastRunAt).toBeNull();
    expect(row?.lastRunStatus).toBeNull();
  });
});
