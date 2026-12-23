import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { schedule, session, todo } from '../src/db/schema.js';
import {
  applyMisfireCoalescing,
  createScheduleRunner,
  MISFIRE_COALESCE_WINDOW_MS,
} from '../src/services/schedules/scheduler-fire.js';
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
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function seedSchedule(
  s: TestServer,
  opts?: { kind?: 'cron' | 'once' | 'webhook'; skipIfRunning?: boolean; withBusyWorker?: boolean },
) {
  seedTaskModel(s);
  const projectId = await postProject(s.app, 'Fire Test');
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Fire target',
    spec: 'Test scheduler fire',
  });
  const createdTodo = (await todoRes.json()) as { id: string };
  if (opts?.withBusyWorker) {
    const machineId = insertMachine(s);
    const now = Date.now();
    const workerId = `worker-busy-${now}`;
    s.db
      .insert(session)
      .values({
        id: workerId,
        teamId: s.team.id,
        projectId,
        kind: 'worker',
        runtime: 'pi',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .update(todo)
      .set({ latestBuildId: workerId, phase: 'building' })
      .where(eq(todo.id, createdTodo.id))
      .run();
  }
  const schedRes = await req(s.app, 'POST', '/api/schedules', {
    todoId: createdTodo.id,
    kind: 'cron',
    cron: '*/5 * * * *',
    tz: 'UTC',
    skipIfRunning: opts?.skipIfRunning ?? false,
  });
  const created = (await schedRes.json()) as { id: string };
  if (opts?.kind === 'webhook') {
    s.db
      .update(schedule)
      .set({ kind: 'webhook', cron: null, skipIfRunning: opts.skipIfRunning ?? false })
      .where(eq(schedule.id, created.id))
      .run();
  }
  const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
  if (!row) throw new Error('expected schedule row');
  return { row, todoId: createdTodo.id };
}

describe('scheduler-fire unit coverage', () => {
  test('applyMisfireCoalescing respects null nextRunAt, exact window boundary, expired window, and invalid cron', async () => {
    const s = boot();
    const { row } = await seedSchedule(s);
    const armedAt = row.createdAt ?? 1_000_000;
    const windowMs = MISFIRE_COALESCE_WINDOW_MS;

    expect(applyMisfireCoalescing(s.svc, { ...row, nextRunAt: null }, armedAt + windowMs * 2)).toBe(
      false,
    );
    expect(
      applyMisfireCoalescing(
        s.svc,
        { ...row, nextRunAt: armedAt, createdAt: armedAt, missedRunWindowMs: windowMs },
        armedAt + windowMs,
      ),
    ).toBe(false);
    expect(
      applyMisfireCoalescing(
        s.svc,
        { ...row, nextRunAt: armedAt, createdAt: armedAt, missedRunWindowMs: windowMs },
        armedAt + windowMs + 1,
      ),
    ).toBe(true);

    const { row: badCronRow } = await seedSchedule(s);
    const badArmed = badCronRow.createdAt ?? 1_000_000;
    expect(
      applyMisfireCoalescing(
        s.svc,
        { ...badCronRow, cron: 'not-a-cron', nextRunAt: badArmed, createdAt: badArmed },
        badArmed + windowMs + 1,
      ),
    ).toBe(true);
    const paused = s.db.select().from(schedule).where(eq(schedule.id, badCronRow.id)).get();
    expect(paused?.enabled).toBe(false);
    expect(paused?.pausedReason).toBeTruthy();
  });

  test('skipIfRunning skips busy workers, does not skip idle todos, and handles webhook timeout vs keyed trigger', async () => {
    const s = boot();
    const now = Date.now();
    const runner = createScheduleRunner(s.svc);

    const busy = await seedSchedule(s, { skipIfRunning: true, withBusyWorker: true });
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, busy.row.id))
      .run();
    const busyRow = s.db.select().from(schedule).where(eq(schedule.id, busy.row.id)).get()!;
    await runner.runSchedule(busyRow, now);
    const afterBusy = s.db.select().from(schedule).where(eq(schedule.id, busy.row.id)).get();
    expect(afterBusy?.lastRunStatus).toBe('skipped_running');

    const idle = await seedSchedule(s, { skipIfRunning: true, withBusyWorker: false });
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, idle.row.id))
      .run();
    const idleRow = s.db.select().from(schedule).where(eq(schedule.id, idle.row.id)).get()!;
    await runner.runSchedule(idleRow, now);
    const afterIdle = s.db.select().from(schedule).where(eq(schedule.id, idle.row.id)).get();
    expect(afterIdle?.lastRunStatus).not.toBe('skipped_running');

    const whTimeout = await seedSchedule(s, {
      kind: 'webhook',
      skipIfRunning: true,
      withBusyWorker: true,
    });
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000, lastTriggerKey: null })
      .where(eq(schedule.id, whTimeout.row.id))
      .run();
    const whTimeoutRow = s.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, whTimeout.row.id))
      .get()!;
    await runner.runSchedule(whTimeoutRow, now);
    const afterTimeout = s.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, whTimeout.row.id))
      .get();
    expect(afterTimeout?.lastRunStatus).toBe('skipped_running');
    expect(afterTimeout?.enabled).toBe(false);

    const whKeyed = await seedSchedule(s, {
      kind: 'webhook',
      skipIfRunning: true,
      withBusyWorker: true,
    });
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000, lastTriggerKey: 'wh-evt-1' })
      .where(eq(schedule.id, whKeyed.row.id))
      .run();
    const whKeyedRow = s.db.select().from(schedule).where(eq(schedule.id, whKeyed.row.id)).get()!;
    await runner.runSchedule(whKeyedRow, now);
    const afterKeyed = s.db.select().from(schedule).where(eq(schedule.id, whKeyed.row.id)).get();
    expect(afterKeyed?.lastRunStatus).toBe('skipped_running');
    expect(afterKeyed?.enabled).toBe(true);
  });

  test('deletes orphan schedule with null todoId and null chiefThreadId', async () => {
    const s = boot();
    const now = Date.now();
    const { row } = await seedSchedule(s, { skipIfRunning: true });
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, row.id))
      .run();
    const armed = s.db.select().from(schedule).where(eq(schedule.id, row.id)).get()!;
    const orphan = { ...armed, todoId: null, chiefThreadId: null };
    const runner = createScheduleRunner(s.svc);
    await runner.runSchedule(orphan, now);
    expect(s.db.select().from(schedule).where(eq(schedule.id, row.id)).get()).toBeUndefined();
  });
});
