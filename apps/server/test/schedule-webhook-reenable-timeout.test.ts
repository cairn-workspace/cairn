import { todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { schedule } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { listAutomationRuns } from '../src/services/automation-pipeline.js';
import { fireScheduleWebhook } from '../src/services/schedule-webhook.js';
import { createScheduler } from '../src/services/scheduler.js';
import { reenableSchedule } from '../src/services/schedules.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupWebhookSchedule() {
  const s = bootServer();
  servers.push(s);
  const machineId = insertMachine(s);
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const projectId = await postProject(s.app, 'Webhook Timeout Project', {
    localPath: '/tmp/cairn-webhook-timeout',
  });
  const todoDoc = todoRecordSchema.parse(
    await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Webhook Wait Task',
        spec: 'wait for webhook',
      })
    ).json(),
  );
  seedTaskModel(s);
  const scheduler = createScheduler(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
    { tickMs: 60_000 },
  );
  const res = await req(s.app, 'POST', '/api/schedules', {
    todoId: todoDoc.id,
    kind: 'webhook',
    prompt: 'handle webhook',
    triggerSpec: { wait: { timeoutMs: 1_000 } },
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as { id: string; webhookToken: string };
  return { s, created, scheduler };
}

describe('webhook timeout after reenableSchedule and rotateWebhook', () => {
  test('reenableSchedule clears lastTriggerKey so wait timeout fires as timeout without duplicate spin', async () => {
    const baseTime = 1_797_676_760_000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const { s, created, scheduler } = await setupWebhookSchedule();

    const fired = fireScheduleWebhook(s.svc, created.webhookToken, 'deliv-1', {
      payload: { ok: true },
    });
    expect(fired.result).toBe('fired');
    await scheduler.tick();

    const reenableAt = baseTime + 5_000;
    vi.setSystemTime(reenableAt);
    const reenabled = reenableSchedule(s.svc, created.id, reenableAt);
    expect(reenabled?.enabled).toBe(true);
    expect(reenabled?.nextRunAt).toBe(reenableAt + 1_000);
    expect(reenabled?.lastTriggerKey).toBeNull();

    vi.setSystemTime(reenableAt + 2_000);
    await scheduler.tick();
    await scheduler.tick();

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(false);
    expect(after?.nextRunAt).toBeNull();

    const runs = listAutomationRuns(s.db, created.id);
    expect(runs.filter((r) => r.status === 'duplicate')).toHaveLength(0);
    expect(runs.filter((r) => r.triggerKind === 'timeout')).toHaveLength(1);
  });

  test('rotateWebhook clears stale lastTriggerKey so rearmed wait timeout fires cleanly', async () => {
    const baseTime = 1_797_676_800_000;
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const { s, created, scheduler } = await setupWebhookSchedule();

    const fired = fireScheduleWebhook(s.svc, created.webhookToken, 'deliv-rot-1', {
      payload: { ok: true },
    });
    expect(fired.result).toBe('fired');
    await scheduler.tick();

    const rotateAt = baseTime + 5_000;
    vi.setSystemTime(rotateAt);
    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'webhook',
      prompt: 'handle webhook rotated',
      enabled: true,
      rotateWebhook: true,
      triggerSpec: { wait: { timeoutMs: 1_000 } },
    });
    expect(putRes.status).toBe(200);

    const rotatedRow = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(rotatedRow?.lastTriggerKey).toBeNull();
    expect(rotatedRow?.nextRunAt).toBe(rotateAt + 1_000);

    vi.setSystemTime(rotateAt + 2_000);
    await scheduler.tick();
    await scheduler.tick();

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(false);
    expect(after?.nextRunAt).toBeNull();

    const runs = listAutomationRuns(s.db, created.id);
    expect(runs.filter((r) => r.status === 'duplicate')).toHaveLength(0);
    expect(runs.filter((r) => r.triggerKind === 'timeout')).toHaveLength(1);
  });
});
