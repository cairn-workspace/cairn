import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { schedule, session, todo } from '../src/db/schema.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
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

async function seedLiveWorkerTodo(s: TestServer, title: string) {
  const machineId = insertMachine(s);
  const sent: unknown[] = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    if ((event as { type?: string }).type === 'oar.worker.input') sent.push(event);
  });
  seedTaskModel(s);
  const projectId = await postProject(s.app, `race-${title}`);
  const createdTodo = (await (
    await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title,
      spec: 'Check schedule fire race',
    })
  ).json()) as { id: string };
  const now = Date.now();
  const workerId = `worker-${title}`;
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
  return { todoId: createdTodo.id, sent };
}

describe('fireSchedule re-checks enabled/nextRunAt across awaits (#5790)', () => {
  test('aborts dispatch and keeps nextRunAt null when paused during precheck', async () => {
    const s = boot();
    const { todoId, sent } = await seedLiveWorkerTodo(s, 'pause-precheck');
    const now = Date.now();
    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId,
        kind: 'cron',
        cron: '*/5 * * * *',
        tz: 'UTC',
        precheckCommand: 'sleep 0.25',
      })
    ).json()) as { id: string };

    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();

    const scheduler = createScheduler(
      { ...s.svc } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    const tickPromise = scheduler.tick(now);
    await new Promise((r) => setTimeout(r, 80));

    const pauseRes = await req(s.app, 'PATCH', `/api/schedules/${created.id}`, { enabled: false });
    expect(pauseRes.status).toBe(200);

    await tickPromise;
    scheduler.stop();

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(sent).toHaveLength(0);
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
    expect(row?.lastRunStatus).not.toBe('started');
  });

  test('aborts stale fire and preserves edited nextRunAt when cron is updated during precheck', async () => {
    const s = boot();
    const { todoId, sent } = await seedLiveWorkerTodo(s, 'edit-precheck');
    const now = Date.now();
    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId,
        kind: 'cron',
        cron: '*/5 * * * *',
        tz: 'UTC',
        precheckCommand: 'sleep 0.25',
      })
    ).json()) as { id: string };

    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();

    const scheduler = createScheduler(
      { ...s.svc } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    const tickPromise = scheduler.tick(now);
    await new Promise((r) => setTimeout(r, 80));

    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'cron',
      cron: '0 3 * * *',
      tz: 'UTC',
    });
    expect(putRes.status).toBe(200);
    const editedNextRunAt = s.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, created.id))
      .get()?.nextRunAt;
    expect(editedNextRunAt).not.toBeNull();

    await tickPromise;
    scheduler.stop();

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(sent).toHaveLength(0);
    expect(row?.enabled).toBe(true);
    expect(row?.nextRunAt).toBe(editedNextRunAt);
  });

  test('does not write dirty nextRunAt when schedule is paused during await dispatchOarWorker', async () => {
    const s = boot();
    const machineId = insertMachine(s);
    seedTaskModel(s);
    const projectId = await postProject(s.app, 'race-oar-dispatch');
    const createdTodo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'OAR dispatch race',
        spec: 'Check pause during dispatchOarWorker',
      })
    ).json()) as { id: string };
    const now = Date.now();
    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: createdTodo.id,
        kind: 'cron',
        cron: '*/5 * * * *',
        tz: 'UTC',
      })
    ).json()) as { id: string };

    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();

    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event !== undefined) {
        s.db
          .update(schedule)
          .set({ enabled: false, nextRunAt: null })
          .where(eq(schedule.id, created.id))
          .run();
      }
    });

    const scheduler = createScheduler(
      { ...s.svc } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    await scheduler.tick(now);
    scheduler.stop();

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
  });
});
