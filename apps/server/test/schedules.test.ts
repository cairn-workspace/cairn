import {
  type MachineStreamEvent,
  type ScheduleRecord,
  scheduleRecordSchema,
  type TodoRecord,
  todoRecordSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  project as projectTable,
  schedule,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import {
  pauseSchedule,
  serverTimezone,
  wallClockParts,
} from '../src/services/schedules/schedules.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const TZ = 'Asia/Shanghai';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  const machineId = insertMachine(s);
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  servers.push(s);
  return { ...s, machineId };
}
afterEach(() => {
  vi.useRealTimers();
  while (servers.length > 0) servers.pop()?.dispose();
});

async function withTodo(title = '每天巡检 r3-lifecycle') {
  const s = boot();
  const projectId = await postProject(s.app, 'r3-lifecycle', {
    localPath: '/tmp/cairn-schedule-test',
  });
  const todoDoc = todoRecordSchema.parse(
    await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title, spec: '巡检 README' })
    ).json(),
  );
  seedTaskModel(s);
  const scheduler = createScheduler(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
    { tickMs: 60_000 },
  );
  return { ...s, projectId, todoDoc, scheduler };
}

function workerSessionsOf(s: TestServer) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.kind, 'worker')).all();
}

async function todoOf(s: TestServer, todoId: string): Promise<TodoRecord> {
  return todoRecordSchema.parse(await (await req(s.app, 'GET', `/api/todos/${todoId}`)).json());
}

async function runToDone(s: TestServer & { projectId: string }, todoId: string): Promise<string> {
  const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
    prompt: 'initial run',
    cwd: '/tmp',
    projectId: s.projectId,
  });
  s.db
    .update(sessionTable)
    .set({ status: 'completed', updatedAt: Date.now() })
    .where(eq(sessionTable.id, dispatched.workerSessionId))
    .run();
  s.db
    .update(todoTable)
    .set({ latestBuildId: dispatched.workerSessionId, phase: 'done' })
    .where(eq(todoTable.id, todoId))
    .run();
  return dispatched.workerSessionId;
}

describe('schedule CRUD (record = the r3 §8.3 measured shape)', () => {
  test('POST /api/schedules once -> 201 ScheduleRecord (at=nextRunAt, with an embedded todo summary)', async () => {
    const s = await withTodo();
    const at = new Date('2026-09-24T14:30:00+08:00').getTime();
    const res = await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'once',
      at,
      tz: TZ,
    });
    expect(res.status).toBe(201);
    const record = scheduleRecordSchema.parse(await res.json());
    expect(record).toMatchObject({
      teamId: s.team.id,
      projectId: s.projectId,
      todoId: s.todoDoc.id,
      kind: 'once',
      at,
      tz: TZ,
      nextRunAt: at,
      createdBy: s.user.id,
    });
    expect(record.todo).toEqual({
      seqNum: s.todoDoc.seqNum,
      title: s.todoDoc.title,
      phase: 'todo',
      projectName: 'r3-lifecycle',
      ownerId: s.user.id,
    });
  });

  test('GET /api/schedules?team= (parameter name team, the 02 §6.1 measured shape); unknown team 404', async () => {
    const s = await withTodo();
    await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'once',
      at: new Date('2026-09-24T00:00:00+08:00').getTime(),
      tz: TZ,
    });
    const list = (await (
      await req(s.app, 'GET', `/api/schedules?team=${s.team.id}`)
    ).json()) as ScheduleRecord[];
    expect(list).toHaveLength(1);
    expect(scheduleRecordSchema.safeParse(list[0]).success).toBe(true);
    expect((await req(s.app, 'GET', '/api/schedules?team=nope')).status).toBe(404);
  });

  test('DELETE /api/schedules/{id} -> 204; deleting again 404 (DELETE_FACE [inferred] same name)', async () => {
    const s = await withTodo();
    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: s.todoDoc.id,
        kind: 'once',
        at: new Date('2026-09-24T00:00:00+08:00').getTime(),
        tz: TZ,
      })
    ).json()) as ScheduleRecord;
    expect((await req(s.app, 'DELETE', `/api/schedules/${created.id}`)).status).toBe(204);
    expect((await req(s.app, 'DELETE', `/api/schedules/${created.id}`)).status).toBe(404);
    const list = (await (await req(s.app, 'GET', '/api/schedules')).json()) as unknown[];
    expect(list).toHaveLength(0);
  });

  test('validation surface: a once-schedule keeps any minute; a bad body 400; an unknown todo 404', async () => {
    const s = await withTodo();
    await expect(
      req(s.app, 'POST', '/api/schedules', {
        todoId: s.todoDoc.id,
        kind: 'once',
        at: new Date('2026-09-24T14:07:00+08:00').getTime(),
        tz: TZ,
      }).then(async (r) => {
        expect(r.status).toBe(201);
        const body = (await r.json()) as { at: number };
        expect(body.at).toBe(new Date('2026-09-24T14:07:00+08:00').getTime());
      }),
    ).resolves.toBeUndefined();
    expect(
      (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'daily',
          at: new Date('2026-09-01T09:05:00+08:00').getTime(),
          tz: TZ,
        })
      ).status,
    ).toBe(201);
    for (const minute of [7, 47]) {
      const at = new Date(`2026-09-24T14:${String(minute).padStart(2, '0')}:00+08:00`).getTime();
      const res = await req(s.app, 'POST', '/api/schedules', {
        todoId: s.todoDoc.id,
        kind: 'once',
        at,
        tz: TZ,
      });
      expect(res.status, `minute ${minute}`).toBe(201);
    }
    expect(
      (await req(s.app, 'POST', '/api/schedules', { todoId: s.todoDoc.id, kind: 'once' })).status,
    ).toBe(400);
    expect(
      (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: 'nope',
          kind: 'once',
          at: new Date('2026-09-24T00:00:00+08:00').getTime(),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          projectId: 'other-project',
          kind: 'once',
          at: new Date('2026-09-24T00:00:00+08:00').getTime(),
        })
      ).status,
    ).toBe(400);
  });

  test('tz default = the server local timezone (the tz note says it runs in your local timezone (...), 01 §4.2)', async () => {
    const s = await withTodo();
    const now = Date.now();
    const at = Math.ceil((now + 3_600_000) / 900_000) * 900_000;
    const record = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', { todoId: s.todoDoc.id, kind: 'once', at })
      ).json(),
    );
    expect(record.tz).toBe(serverTimezone());
  });
});

describe('periodic-slot nextRunAt (cron tz-aware; the hourly/daily/weekly enum words [inferred] 02 §6.2)', () => {
  test('daily: the next fire = 14:30 wall clock in tz, strictly after the creation time', async () => {
    const s = await withTodo();
    const anchor = new Date('2026-09-01T14:30:00+08:00').getTime();
    const t0 = Date.now();
    const record = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'daily',
          at: anchor,
          tz: TZ,
        })
      ).json(),
    );
    const next = record.nextRunAt as number;
    expect(next).toBeGreaterThan(t0);
    expect(next - t0).toBeLessThanOrEqual(24 * 3_600_000 + 60_000);
    const parts = wallClockParts(next, TZ);
    expect(parts).toMatchObject({ hour: 14, minute: 30 });
    expect(next % 1000).toBe(0);
  });

  test('hourly: the next fire = minute 45 of every hour (the slot anchor)', async () => {
    const s = await withTodo();
    const anchor = new Date('2026-09-01T09:45:00+08:00').getTime();
    const t0 = Date.now();
    const record = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'hourly',
          at: anchor,
          tz: TZ,
        })
      ).json(),
    );
    const next = record.nextRunAt as number;
    expect(next).toBeGreaterThan(t0);
    expect(next - t0).toBeLessThanOrEqual(3_600_000 + 60_000);
    expect(wallClockParts(next, TZ).minute).toBe(45);
  });

  test('weekly: the next fire = the anchor weekday + wall clock (Wednesday 09:00)', async () => {
    const s = await withTodo();
    const anchor = new Date('2026-09-23T09:00:00+08:00').getTime();
    const record = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'weekly',
          at: anchor,
          tz: TZ,
        })
      ).json(),
    );
    const next = record.nextRunAt as number;
    const nextDate = new Date(next);
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(
      nextDate,
    );
    expect(weekday).toBe('Wed');
    expect(wallClockParts(next, TZ)).toMatchObject({ hour: 9, minute: 0 });
    expect(next - Date.now()).toBeLessThanOrEqual(7 * 24 * 3_600_000 + 60_000);
  });
});

describe('scheduled thread continuation', () => {
  test('a local project schedule fire dispatches a runner worktree instead of the project path', async () => {
    const s = await withTodo();
    s.db
      .update(projectTable)
      .set({
        repoKind: 'local',
        localPath: '/tmp/cairn-schedule-test',
        localMachineId: s.machineId,
        baseBranch: 'main',
      })
      .where(eq(projectTable.id, s.projectId))
      .run();
    const frames: MachineStreamEvent[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, s.machineId, (event) => {
      frames.push(event);
    });
    try {
      await req(s.app, 'POST', '/api/schedules', {
        todoId: s.todoDoc.id,
        kind: 'once',
        at: new Date('2026-09-23T00:00:00+08:00').getTime(),
        tz: TZ,
      });
      await s.scheduler.tick();
      const workerEvent = frames.find((event) => event.type === 'oar.worker') as
        | Record<string, unknown>
        | undefined;
      expect(workerEvent?.workspace).toEqual({
        repoKind: 'local',
        projectId: s.projectId,
        localPath: '/tmp/cairn-schedule-test',
        baseBranch: 'main',
        branch: `cairn/task-${workerEvent?.sessionId}`,
      });
      expect('cwd' in (workerEvent ?? {})).toBe(false);
    } finally {
      release();
    }
  });

  test('a once schedule retains its completed run without scheduling another wake', async () => {
    const s = await withTodo();
    const at = new Date('2026-09-23T00:00:00+08:00').getTime();
    await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'once',
      at,
      tz: TZ,
    });
    await s.scheduler.tick();
    const sessions = workerSessionsOf(s);
    expect(sessions).toHaveLength(1);
    const t = await todoOf(s, s.todoDoc.id);
    expect(t.phase).toBe('building');
    expect(t.latestBuildId).toBe(sessions[0]?.id);
    const list = (await (await req(s.app, 'GET', '/api/schedules')).json()) as unknown[];
    expect(list).toHaveLength(1);
    const started = scheduleRecordSchema.parse(
      ((await (await req(s.app, 'GET', '/api/schedules')).json()) as ScheduleRecord[])[0],
    );
    expect(started).toMatchObject({
      enabled: true,
      nextRunAt: null,
      lastRunAt: expect.any(Number),
      lastRunStatus: 'started',
      lastRunError: null,
    });
    await s.scheduler.tick(Date.now() + 86_400_000);
    expect(workerSessionsOf(s)).toHaveLength(1);
  });

  test('a done task continues its existing build and history', async () => {
    const s = await withTodo();
    const firstSessionId = await runToDone(s, s.todoDoc.id);
    expect((await todoOf(s, s.todoDoc.id)).phase).toBe('done');
    await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'once',
      at: new Date('2026-09-23T00:00:00+08:00').getTime(),
      tz: TZ,
    });
    await s.scheduler.tick();
    const sessions = workerSessionsOf(s);
    expect(sessions).toHaveLength(2);
    const t = await todoOf(s, s.todoDoc.id);
    expect(t.phase).toBe('building');
    expect(t.latestBuildId).not.toBe(firstSessionId);
  });

  test('an owner schedule continues a legacy review thread without cancelling its build', async () => {
    const s = await withTodo();
    const oldSessionId = await runToDone(s, s.todoDoc.id);
    expect((await todoOf(s, s.todoDoc.id)).phase).toBe('done');
    await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'once',
      at: new Date('2026-09-23T00:00:00+08:00').getTime(),
      tz: TZ,
    });
    await s.scheduler.tick();
    const oldSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, oldSessionId))
      .get();
    expect(oldSession).toMatchObject({ id: oldSessionId, status: 'completed' });
    const t = await todoOf(s, s.todoDoc.id);
    expect(t.phase).toBe('building');
    expect(workerSessionsOf(s)).toHaveLength(2);
  });

  test('a periodic slot rolls nextRunAt after firing (the row kept, with a once-dequeued control group)', async () => {
    const s = await withTodo();
    const anchor = new Date('2026-09-01T00:00:00+08:00').getTime();
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'hourly',
          at: anchor,
          tz: TZ,
        })
      ).json(),
    );
    const firstNext = created.nextRunAt as number;
    await s.scheduler.tick(firstNext + 1_000);
    const after = scheduleRecordSchema.parse(
      ((await (await req(s.app, 'GET', '/api/schedules')).json()) as ScheduleRecord[])[0],
    );
    expect(after.id).toBe(created.id);
    expect(after.nextRunAt as number).toBeGreaterThan(firstNext);
    expect(wallClockParts(after.nextRunAt as number, TZ).minute).toBe(0);
    expect(after.lastRunStatus).toBe('started');
    expect(workerSessionsOf(s)).toHaveLength(1);
  });

  test('an in-progress phase is not preempted: skipped this round, the periodic slot still rolls [design]', async () => {
    const s = await withTodo();
    const active = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'in-progress run',
      cwd: '/tmp',
      projectId: s.projectId,
    });
    s.db
      .update(todoTable)
      .set({ latestBuildId: active.workerSessionId, phase: 'building' })
      .where(eq(todoTable.id, s.todoDoc.id))
      .run();
    const anchor = new Date('2026-09-01T00:15:00+08:00').getTime();
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'hourly',
          at: anchor,
          tz: TZ,
        })
      ).json(),
    );
    await s.scheduler.tick((created.nextRunAt as number) + 1_000);
    expect(workerSessionsOf(s)).toHaveLength(1);
    expect((await todoOf(s, s.todoDoc.id)).phase).toBe('building');
    const after = scheduleRecordSchema.parse(
      ((await (await req(s.app, 'GET', '/api/schedules')).json()) as ScheduleRecord[])[0],
    );
    expect(after.nextRunAt as number).toBeGreaterThan(created.nextRunAt as number);
  });

  test('orphan self-healing: the todo already deleted -> dequeued [design]', async () => {
    const s = await withTodo();
    await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'once',
      at: new Date('2026-09-23T00:00:00+08:00').getTime(),
      tz: TZ,
    });
    s.db.delete(todoTable).where(eq(todoTable.id, s.todoDoc.id)).run();
    await s.scheduler.tick();
    const list = (await (await req(s.app, 'GET', '/api/schedules')).json()) as unknown[];
    expect(list).toEqual([]);
    expect(workerSessionsOf(s)).toHaveLength(0);
  });
});

describe('PATCH /api/schedules/{id} enabled (pause and resume)', () => {
  const DAY = 24 * 3_600_000;

  async function createDaily(s: Awaited<ReturnType<typeof withTodo>>) {
    return scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'daily',
          at: new Date('2026-09-01T14:30:00+08:00').getTime(),
          tz: TZ,
        })
      ).json(),
    );
  }

  async function patch(s: TestServer, id: string, body: unknown) {
    return req(s.app, 'PATCH', `/api/schedules/${id}`, body);
  }

  test('a paused schedule does not fire across three periods; resuming recomputes from now without a burst', async () => {
    const s = await withTodo();
    const created = await createDaily(s);
    const t0 = created.nextRunAt as number;
    const paused = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: false })).json(),
    );
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null });
    for (const k of [1, 2, 3]) await s.scheduler.tick(t0 + k * DAY);
    expect(workerSessionsOf(s)).toHaveLength(0);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0 + 3 * DAY + 60_000);
    const now = Date.now();
    const resumed = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: true })).json(),
    );
    expect(resumed.enabled).toBe(true);
    expect(resumed.nextRunAt).toBeGreaterThan(now);
    expect((resumed.nextRunAt as number) - now).toBeLessThanOrEqual(DAY);
    expect(wallClockParts(resumed.nextRunAt as number, TZ)).toMatchObject({ hour: 14, minute: 30 });
    await s.scheduler.tick(now);
    expect(workerSessionsOf(s)).toHaveLength(0);
    await s.scheduler.tick(resumed.nextRunAt as number);
    expect(workerSessionsOf(s)).toHaveLength(1);
  });

  test('resuming a cron schedule recomputes the next run from now', async () => {
    const s = await withTodo();
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'cron',
          cron: '0 9 * * *',
          tz: TZ,
        })
      ).json(),
    );
    await patch(s, created.id, { enabled: false });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(created.nextRunAt! + 10 * DAY);
    const now = Date.now();
    const resumed = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: true })).json(),
    );
    expect(resumed.nextRunAt).toBeGreaterThan(now);
    expect((resumed.nextRunAt as number) - now).toBeLessThanOrEqual(DAY);
    expect(wallClockParts(resumed.nextRunAt as number, TZ)).toMatchObject({ hour: 9, minute: 0 });
  });

  test('resuming a once schedule whose time passed fires it once at the next tick', async () => {
    const s = await withTodo();
    const at = Math.ceil((Date.now() + 2 * DAY) / 900_000) * 900_000;
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'once',
          at,
          tz: TZ,
        })
      ).json(),
    );
    await patch(s, created.id, { enabled: false });
    await s.scheduler.tick(at + DAY);
    expect(workerSessionsOf(s)).toHaveLength(0);
    const resumed = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: true })).json(),
    );
    expect(resumed.nextRunAt).toBeGreaterThan(0);
    await s.scheduler.tick(resumed.nextRunAt as number);
    expect(workerSessionsOf(s)).toHaveLength(1);
  });

  test('resuming a once schedule still in the future keeps its anchor', async () => {
    const s = await withTodo();
    const at = Math.ceil((Date.now() + 3 * DAY) / 900_000) * 900_000;
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todoDoc.id,
          kind: 'once',
          at,
          tz: TZ,
        })
      ).json(),
    );
    await patch(s, created.id, { enabled: false });
    const resumed = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: true })).json(),
    );
    expect(resumed.nextRunAt).toBe(at);
  });

  test('resuming clears the pause reason and the retry delay', async () => {
    const s = await withTodo();
    const created = await createDaily(s);
    pauseSchedule(s.svc, created.id, 'boom');
    const resumed = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: true })).json(),
    );
    expect(resumed.pausedReason).toBeNull();
    expect(resumed.nextRunAt).not.toBeNull();
  });

  test('PATCH is idempotent: repeating pause or resume leaves the record unchanged', async () => {
    const s = await withTodo();
    const created = await createDaily(s);
    const first = await (await patch(s, created.id, { enabled: true })).json();
    expect(first).toEqual(created);
    const a = await (await patch(s, created.id, { enabled: false })).json();
    const b = await (await patch(s, created.id, { enabled: false })).json();
    expect(b).toEqual(a);
    pauseSchedule(s.svc, created.id, 'Task archived');
    const c = scheduleRecordSchema.parse(
      await (await patch(s, created.id, { enabled: false })).json(),
    );
    expect(c.pausedReason).toBe('Task archived');
  });

  test('unknown id 404; invalid body 400; extra fields 400', async () => {
    const s = await withTodo();
    const created = await createDaily(s);
    expect((await patch(s, 'nope', { enabled: false })).status).toBe(404);
    expect((await patch(s, created.id, {})).status).toBe(400);
    expect((await patch(s, created.id, { enabled: 'no' })).status).toBe(400);
    expect((await patch(s, created.id, { enabled: false, kind: 'once' })).status).toBe(400);
  });

  test('archived projects reject POST, PUT, PATCH, and DELETE schedule mutations with 409', async () => {
    const s = await withTodo();
    const created = await createDaily(s);
    const archived = await req(s.app, 'POST', `/api/projects/${s.projectId}/archive`, {});
    expect(archived.status).toBe(200);

    const at = Date.now() + DAY;
    const createRes = await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'daily',
      at,
      tz: TZ,
    });
    expect(createRes.status).toBe(409);

    const updateRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'daily',
      at,
      tz: TZ,
      prompt: 'updated on archived project',
    });
    expect(updateRes.status).toBe(409);

    const patchRes = await patch(s, created.id, { enabled: false });
    expect(patchRes.status).toBe(409);

    const deleteRes = await req(s.app, 'DELETE', `/api/schedules/${created.id}`);
    expect(deleteRes.status).toBe(409);
    expect(s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()).toBeDefined();
  });
  test('re-enabling a paused wait-timeout webhook schedule via PUT or PATCH rearms nextRunAt and clears lastTriggerKey', async () => {
    const s = await withTodo();
    const createRes = await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todoDoc.id,
      kind: 'webhook',
      tz: TZ,
      triggerSpec: { wait: { timeoutMs: 60_000 } },
    });
    expect(createRes.status).toBe(201);
    const created = scheduleRecordSchema.parse(await createRes.json());
    expect(created.nextRunAt).not.toBeNull();

    s.db
      .update(schedule)
      .set({ lastTriggerKey: 'webhook:prior-1:100' })
      .where(eq(schedule.id, created.id))
      .run();

    const pausedRes = await patch(s, created.id, { enabled: false });
    expect(pausedRes.status).toBe(200);
    const paused = scheduleRecordSchema.parse(await pausedRes.json());
    expect(paused.enabled).toBe(false);
    expect(paused.nextRunAt).toBeNull();

    const beforePut = Date.now();
    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'webhook',
      tz: TZ,
      enabled: true,
      triggerSpec: { wait: { timeoutMs: 60_000 } },
    });
    const afterPut = Date.now();
    expect(putRes.status).toBe(200);
    const resumedByPut = scheduleRecordSchema.parse(await putRes.json());
    expect(resumedByPut.enabled).toBe(true);
    expect(resumedByPut.nextRunAt).not.toBeNull();
    expect(resumedByPut.nextRunAt as number).toBeGreaterThanOrEqual(beforePut + 60_000);
    expect(resumedByPut.nextRunAt as number).toBeLessThanOrEqual(afterPut + 60_000);
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.lastTriggerKey,
    ).toBeNull();

    s.db
      .update(schedule)
      .set({ lastTriggerKey: 'webhook:prior-2:200' })
      .where(eq(schedule.id, created.id))
      .run();
    expect((await patch(s, created.id, { enabled: false })).status).toBe(200);

    const beforePatch = Date.now();
    const patchRes = await patch(s, created.id, { enabled: true });
    const afterPatch = Date.now();
    expect(patchRes.status).toBe(200);
    const resumedByPatch = scheduleRecordSchema.parse(await patchRes.json());
    expect(resumedByPatch.enabled).toBe(true);
    expect(resumedByPatch.nextRunAt).not.toBeNull();
    expect(resumedByPatch.nextRunAt as number).toBeGreaterThanOrEqual(beforePatch + 60_000);
    expect(resumedByPatch.nextRunAt as number).toBeLessThanOrEqual(afterPatch + 60_000);
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.lastTriggerKey,
    ).toBeNull();
  });
});
