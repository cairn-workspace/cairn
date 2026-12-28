import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, schedule, todo } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { createScheduleRunner } from '../src/services/schedules/scheduler-fire.js';
import { createSchedule, updateSchedule } from '../src/services/schedules/schedules.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedMachine(s: TestServer, id: string, name: string, teamId = s.team.id) {
  const now = Date.now();
  s.db
    .insert(machine)
    .values({
      id,
      teamId,
      name,
      online: true,
      lastSeenAt: now,
    })
    .run();
}

describe('schedule 5-minute cadence minimum and optional machineId (#7915)', () => {
  test('enforces 5-minute minimum cadence on POST/PUT /api/schedules and service CRUD', async () => {
    const s = boot();
    const chief = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chief);

    for (const cron of ['* * * * *', '*/1 * * * *', '*/4 * * * *', '0,3 * * * *']) {
      const badRes = await req(s.app, 'POST', '/api/schedules', {
        chiefThreadId: thread.id,
        kind: 'cron',
        cron,
        prompt: 'Too frequent',
      });
      expect(badRes.status, `POST ${cron}`).toBe(400);
    }

    const okRes = await req(s.app, 'POST', '/api/schedules', {
      chiefThreadId: thread.id,
      kind: 'cron',
      cron: '*/5 * * * *',
      prompt: 'Every 5 minutes',
    });
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as { id: string; cron: string; machineId: string | null };
    expect(created.cron).toBe('*/5 * * * *');
    expect(created.machineId).toBeNull();

    const badPut = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'cron',
      cron: '*/2 * * * *',
    });
    expect(badPut.status).toBe(400);

    const okPut = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'cron',
      cron: '*/15 * * * *',
    });
    expect(okPut.status).toBe(200);
    expect(((await okPut.json()) as { cron: string }).cron).toBe('*/15 * * * *');
  });

  test('persists optional machineId (null auto vs explicit) and rejects unknown machineId', async () => {
    const s = boot();
    const chief = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chief);
    seedMachine(s, 'mach-mac', 'Mac mini');

    const badMachine = await req(s.app, 'POST', '/api/schedules', {
      chiefThreadId: thread.id,
      kind: 'cron',
      cron: '*/10 * * * *',
      prompt: 'Unknown machine',
      machineId: 'mach-missing',
    });
    expect(badMachine.status).toBe(404);

    const createdRes = await req(s.app, 'POST', '/api/schedules', {
      chiefThreadId: thread.id,
      kind: 'cron',
      cron: '*/10 * * * *',
      prompt: 'Pinned to Mac mini',
      machineId: 'mach-mac',
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { id: string; machineId: string | null };
    expect(created.machineId).toBe('mach-mac');

    const cleared = updateSchedule(s.svc, created.id, {
      teamId: s.team.id,
      kind: 'cron',
      cron: '*/30 * * * *',
      machineId: null,
    });
    expect(cleared?.record.machineId).toBeNull();

    const listRes = await req(s.app, 'GET', '/api/schedules');
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{ id: string; machineId: string | null }>;
    expect(list.find((r) => r.id === created.id)?.machineId).toBeNull();
  });

  test('dispatches todo schedule to explicit machineId and leaves machineId unset when null (auto)', async () => {
    const s = boot();
    seedMachine(s, 'mach-explicit', 'MacBook Pro');
    const projRes = await req(s.app, 'POST', '/api/projects', { name: 'AutoProj' });
    const proj = (await projRes.json()) as { id: string };
    const todoRes = await req(s.app, 'POST', `/api/projects/${proj.id}/todos`, {
      title: 'Scheduled task',
      spec: 'Run check',
    });
    const task = (await todoRes.json()) as { id: string };

    const dispatchedCalls: Array<{ machineId?: string }> = [];
    const fakeOar = {
      dispatch: async (input: { machineId?: string }) => {
        dispatchedCalls.push({ machineId: input.machineId });
        return { workerSessionId: `worker-${dispatchedCalls.length}` };
      },
    };
    const runner = createScheduleRunner({
      ...s.svc,
      oarWorkers: () => fakeOar as never,
    });

    const explicit = createSchedule(s.svc, {
      teamId: s.team.id,
      todoId: task.id,
      kind: 'cron',
      cron: '*/15 * * * *',
      prompt: 'Run on explicit machine',
      machineId: 'mach-explicit',
      createdBy: s.user.id,
    });
    const explicitRow = s.db.select().from(schedule).where(eq(schedule.id, explicit.id)).get()!;
    await runner.runSchedule(explicitRow, Date.now() + 60_000);
    expect(dispatchedCalls[0]?.machineId).toBe('mach-explicit');

    s.db.update(todo).set({ latestBuildId: null }).where(eq(todo.id, task.id)).run();
    updateSchedule(s.svc, explicit.id, {
      teamId: s.team.id,
      kind: 'cron',
      cron: '*/15 * * * *',
      machineId: null,
    });
    const autoRow = s.db.select().from(schedule).where(eq(schedule.id, explicit.id)).get()!;
    await runner.runSchedule(autoRow, Date.now() + 120_000);
    expect(dispatchedCalls[1]?.machineId).toBeUndefined();
  });
});
