import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { automationRun, schedule as scheduleTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import {
  MANUAL_TRIGGER_KEY_PREFIX,
  pauseSchedule,
  pauseTodoSchedule,
  setScheduleEnabled,
  updateSchedule,
} from '../src/services/schedules/schedules.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupCronSchedule() {
  const s = bootServer();
  servers.push(s);
  const machineId = insertMachine(s);
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const projectId = await postProject(s.app, 'pause-manual-key', {
    localPath: '/tmp/cairn-pause-manual-key',
  });
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'pause-manual-key',
    spec: 'verify stale manual key clearing',
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  seedTaskModel(s);
  const res = await req(s.app, 'POST', '/api/schedules', {
    todoId,
    kind: 'cron',
    cron: '0 * * * *',
    tz: 'UTC',
    prompt: 'hourly check',
    skipIfRunning: true,
    precheckCommand: 'exit 1',
  });
  expect(res.status).toBe(201);
  const sched = (await res.json()) as { id: string };
  const scheduler = createScheduler(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
    { tickMs: 60_000 },
  );
  cleanups.push(() => scheduler.stop());
  return { s, todoId, sched, scheduler };
}

describe('pause/disable/reenable/update clear stale manual trigger key (#5993)', () => {
  test('pauseSchedule + reenableSchedule clears manual: lastTriggerKey so periodic tick enforces skipIfRunning and precheck', async () => {
    const { s, sched, scheduler } = await setupCronSchedule();

    expect((await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).status).toBe(200);
    const armed = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()!;
    expect(armed.lastTriggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX)).toBe(true);

    pauseSchedule(s.svc, sched.id, 'manual pause');
    const paused = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()!;
    expect(paused.enabled).toBe(false);
    expect(paused.lastTriggerKey).toBeNull();

    const reenabled = setScheduleEnabled(s.svc, sched.id, { enabled: true }, s.team.id);
    expect(reenabled?.enabled).toBe(true);
    expect(reenabled?.lastTriggerKey).toBeNull();
    expect(reenabled?.nextRunAt).not.toBeNull();

    await scheduler.tick(reenabled!.nextRunAt! + 1_000);

    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, sched.id))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.triggerKind).toBe('schedule');
    expect(runs[0]?.status).toBe('skipped_precheck');
  });

  test('setScheduleEnabled(false), pauseTodoSchedule, and updateSchedule clear manual: key while preserving non-manual keys', async () => {
    const { s, todoId, sched } = await setupCronSchedule();

    expect((await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).status).toBe(200);
    setScheduleEnabled(s.svc, sched.id, { enabled: false }, s.team.id);
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()?.lastTriggerKey,
    ).toBeNull();

    setScheduleEnabled(s.svc, sched.id, { enabled: true }, s.team.id);
    expect((await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).status).toBe(200);
    pauseTodoSchedule(s.svc, todoId, 'todo archived');
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()?.lastTriggerKey,
    ).toBeNull();

    setScheduleEnabled(s.svc, sched.id, { enabled: true }, s.team.id);
    expect((await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).status).toBe(200);
    expect(
      updateSchedule(s.svc, sched.id, { teamId: s.team.id, kind: 'cron', cron: '30 * * * *' }),
    ).not.toBeNull();
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()?.lastTriggerKey,
    ).toBeNull();

    s.db
      .update(scheduleTable)
      .set({ lastTriggerKey: 'dedupe:keep-me' })
      .where(eq(scheduleTable.id, sched.id))
      .run();
    pauseSchedule(s.svc, sched.id, 'check preserve');
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()?.lastTriggerKey,
    ).toBe('dedupe:keep-me');
    setScheduleEnabled(s.svc, sched.id, { enabled: true }, s.team.id);
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()?.lastTriggerKey,
    ).toBe('dedupe:keep-me');
  });
});
