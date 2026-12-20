import { parseScheduleAt } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { automationRun, chief, chiefMessage, schedule as scheduleTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { convertProviderSchedules } from '../src/services/providers/provider-schedule-conversion.js';
import { executeAutomationsTool } from '../src/services/schedules/automations-tool.js';
import { runScheduleNow } from '../src/services/schedules/schedule-run.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedRoute,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
const cleanups: Array<() => void> = [];

function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  while (servers.length > 0) servers.pop()?.dispose();
});

async function createTodo(s: TestServer, name: string): Promise<string> {
  const projectId = await postProject(s.app, name, { localPath: `/tmp/cairn-${name}` });
  const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: name,
    spec: 'slice a01',
  });
  const body = (await res.json()) as { id: string };
  return body.id;
}

function scheduleRow(s: TestServer, id: string) {
  return s.db.select().from(scheduleTable).where(eq(scheduleTable.id, id)).get();
}

function setOwnerZone(s: TestServer, tz: string): void {
  const chiefRow = ensureChief(s.svc, s.team.id);
  s.db.update(chief).set({ tz }).where(eq(chief.id, chiefRow.id)).run();
}

async function setupScheduledTodo() {
  const s = boot();
  const machineId = insertMachine(s);
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const todoId = await createTodo(s, 'run-now');
  seedTaskModel(s);
  const res = await req(s.app, 'POST', '/api/schedules', {
    todoId,
    kind: 'cron',
    cron: '0 * * * *',
    tz: 'UTC',
    prompt: 'hourly check',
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

describe('run now keeps the periodic schedule', () => {
  test('a periodic fire after a run-now is admitted', async () => {
    const { s, sched, scheduler } = await setupScheduledTodo();

    const manual = (await (await req(s.app, 'POST', `/api/schedules/${sched.id}/run`)).json()) as {
      nextRunAt: number;
    };
    expect(manual.nextRunAt).toBeGreaterThan(0);

    await scheduler.tick(manual.nextRunAt);
    const afterManual = scheduleRow(s, sched.id);
    expect(afterManual?.lastRunAt).toBe(manual.nextRunAt);
    expect(afterManual?.nextRunAt).not.toBeNull();

    const nextFire = afterManual?.nextRunAt as number;
    await scheduler.tick(nextFire);
    const afterPeriodic = scheduleRow(s, sched.id);
    expect(afterPeriodic?.lastRunAt).toBe(nextFire);
  });

  test('a schedule stuck with a consumed manual: key is repaired on startup and still fires', async () => {
    const { s, todoId, sched, scheduler } = await setupScheduledTodo();
    const due = Date.UTC(2026, 11, 12, 10, 0, 0);
    const stuckKey = `manual:${sched.id}:${due - 3_600_000}`;
    s.db
      .update(scheduleTable)
      .set({ nextRunAt: due, lastTriggerKey: stuckKey })
      .where(eq(scheduleTable.id, sched.id))
      .run();
    s.db
      .insert(automationRun)
      .values({
        id: `stuck-${sched.id}`,
        scheduleId: sched.id,
        teamId: s.team.id,
        threadId: todoId,
        triggerKind: 'manual',
        triggerKey: stuckKey,
        status: 'started',
        tokensUsed: 0,
        createdAt: due - 3_600_000,
        startedAt: due - 3_600_000,
        finishedAt: null,
      })
      .run();

    scheduler.start();

    const repaired = scheduleRow(s, sched.id);
    expect(repaired?.lastTriggerKey).toBeNull();
    expect(repaired?.nextRunAt).toBe(due);

    await scheduler.tick(due);
    const fired = scheduleRow(s, sched.id);
    expect(fired?.lastRunAt).toBe(due);
  });
});

describe('every schedule creation path stores the owner zone', () => {
  test('the HTTP API uses the owner zone when the body omits tz', async () => {
    const s = boot();
    setOwnerZone(s, 'Asia/Shanghai');
    const todoId = await createTodo(s, 'tz-http');
    const at = Date.UTC(2099, 0, 1, 1, 0, 0);
    const res = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'daily',
      at,
      prompt: 'morning check',
    });
    expect(res.status).toBe(201);
    const record = (await res.json()) as { id: string; tz: string; nextRunAt: number };
    expect(record.tz).toBe('Asia/Shanghai');
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(record.nextRunAt));
    expect(local).toBe('09:00');
  });

  test('the Coordinator automations tool uses the owner zone', async () => {
    const s = boot();
    setOwnerZone(s, 'Asia/Shanghai');
    const todoId = await createTodo(s, 'tz-tool');
    const at = Date.UTC(2099, 0, 1, 1, 0, 0);
    const ctx = { teamId: s.team.id, createdBy: s.user.id, currentTodoId: todoId };
    const created = executeAutomationsTool(
      s.svc as never,
      {
        action: 'create',
        target: { todoId },
        trigger: { kind: 'weekdays', at },
        prompt: 'workday briefing',
      },
      ctx,
    ) as { tz: string; cron: string };
    expect(created.tz).toBe('Asia/Shanghai');
    expect(created.cron).toBe('0 9 * * 1-5');
  });

  test('provider schedule conversion uses the owner zone', () => {
    const s = boot();
    insertMachine(s, { name: 'mac-runner' });
    seedRoute(s, 'coordinator', { provider: 'devin', modelId: 'm' });
    const chiefRow = ensureChief(s.svc, s.team.id);
    s.db.update(chief).set({ tz: 'Asia/Shanghai' }).where(eq(chief.id, chiefRow.id)).run();
    const threadRow = coordinatorThreadRow(s.svc, chiefRow);
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    s.db
      .insert(chiefMessage)
      .values({
        id: `call-${threadRow.id}`,
        threadId: threadRow.id,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'tc-1',
            name: 'create_cron_job',
            arguments: {
              title: '喝水',
              query: '提醒我喝水',
              schedule_type: 'at',
              schedule: '2099-01-01 09:00',
            },
            isError: false,
          },
        },
        createdAt: claimedAt + 10,
      })
      .run();
    const step = {
      id: 'step-1',
      buildId: threadRow.id,
      kind: 'chief' as const,
      claimedAt,
      createdAt: claimedAt - 1_000,
      scopeProjectId: null,
    };
    convertProviderSchedules(
      { ...s.svc, box: s.secretBox, reposDir: s.reposDir, attachmentsDir: s.attachmentsDir },
      step,
      'devin',
      claimedAt,
    );
    const created = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.chiefThreadId, threadRow.id))
      .all();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      tz: 'Asia/Shanghai',
      at: parseScheduleAt('2099-01-01 09:00', claimedAt, 'Asia/Shanghai'),
    });
  });
});

describe('runScheduleNow on webhook and event schedules', () => {
  test.each(['webhook', 'event'] as const)(
    'classifies %s run-now as manual, skips precheck, and keeps schedule enabled',
    async (kind) => {
      const { s, sched, scheduler } = await setupScheduledTodo();
      const scheduleId = sched.id;
      s.db
        .update(scheduleTable)
        .set({
          kind,
          cron: null,
          precheckCommand: 'exit 1',
          skipIfRunning: true,
          nextRunAt: null,
          lastTriggerKey: null,
          enabled: true,
        })
        .where(eq(scheduleTable.id, scheduleId))
        .run();
      runScheduleNow(s.svc, s.team.id, scheduleId);
      await scheduler.tick();
      await scheduler.tick();
      const row = scheduleRow(s, scheduleId);
      expect(row?.enabled).toBe(true);
      expect(row?.nextRunAt).toBeNull();
      expect(row?.lastTriggerKey).toBeNull();
      const runs = s.db
        .select()
        .from(automationRun)
        .where(eq(automationRun.scheduleId, scheduleId))
        .all();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.triggerKind).toBe('manual');
      expect(runs[0]?.status).not.toBe('skipped_precheck');
    },
  );
});
