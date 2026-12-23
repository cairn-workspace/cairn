import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { automationRun, schedule as scheduleTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { applyMisfireCoalescing } from '../src/services/schedules/scheduler-fire.js';
import {
  applyMissedRunWindow,
  MANUAL_TRIGGER_KEY_PREFIX,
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

async function setupCronWithPrecheck() {
  const s = bootServer();
  servers.push(s);
  const machineId = insertMachine(s);
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const projectId = await postProject(s.app, 'misfire-manual', {
    localPath: '/tmp/cairn-misfire-manual',
  });
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'misfire-manual',
    spec: 'slice a01',
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  seedTaskModel(s);
  const res = await req(s.app, 'POST', '/api/schedules', {
    todoId,
    kind: 'cron',
    cron: '0 * * * *',
    tz: 'UTC',
    prompt: 'hourly check',
    precheckCommand: 'exit 1',
  });
  expect(res.status).toBe(201);
  const sched = (await res.json()) as { id: string };
  const scheduler = createScheduler(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
    { tickMs: 60_000 },
  );
  cleanups.push(() => scheduler.stop());
  return { s, sched, scheduler };
}

describe('misfire coalescing clears stale manual trigger key (#5819)', () => {
  test('applyMisfireCoalescing clears manual: lastTriggerKey so next periodic tick enforces precheck', async () => {
    const { s, sched, scheduler } = await setupCronWithPrecheck();
    expect((await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).status).toBe(200);
    const armed = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()!;
    expect(armed.lastTriggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX)).toBe(true);
    const expiredNow =
      Math.max(armed.nextRunAt!, armed.createdAt ?? armed.nextRunAt!) + 13 * 60 * 60_000;
    expect(applyMisfireCoalescing(s.svc, armed, expiredNow)).toBe(true);
    const after = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()!;
    expect(after.lastRunStatus).toBe('skipped_expired');
    expect(after.lastTriggerKey).toBeNull();
    await scheduler.tick(after.nextRunAt! + 1_000);
    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, sched.id))
      .all();
    expect(runs.at(-1)?.triggerKind).toBe('schedule');
    expect(runs.at(-1)?.status).toBe('skipped_precheck');
  });

  test('applyMissedRunWindow clears manual: lastTriggerKey on expired run', async () => {
    const { s, sched } = await setupCronWithPrecheck();
    expect((await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).status).toBe(200);
    const armed = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()!;
    expect(armed.lastTriggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX)).toBe(true);
    const expiredNow =
      Math.max(armed.nextRunAt!, armed.createdAt ?? armed.nextRunAt!) + 13 * 60 * 60_000;
    expect(applyMissedRunWindow(s.svc, armed, expiredNow)).toBe(true);
    const after = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get()!;
    expect(after.lastRunStatus).toBe('skipped');
    expect(after.lastTriggerKey).toBeNull();
  });
});
