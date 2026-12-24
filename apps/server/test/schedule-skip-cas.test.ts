import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schedule } from '../src/db/schema.js';
import { svcOf } from '../src/routes/helpers.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { bootServer, postProject, req } from './helpers.js';

describe('fireSchedule skip CAS guard against concurrent edits (#5884)', () => {
  test('precheck skip on webhook timeout does not clobber concurrent PUT re-arm', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app);
    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'webhook-cas-5884',
      spec: 'repro',
    });
    expect(todoRes.status).toBe(201);
    const todoRow = (await todoRes.json()) as { id: string };

    const createRes = await req(s.app, 'POST', '/api/schedules', {
      teamId: s.ctx.team.id,
      todoId: todoRow.id,
      kind: 'webhook',
      prompt: 'check webhook',
      precheckCommand: 'sleep 0.25 && exit 1',
      triggerSpec: { wait: { timeoutMs: 1_000 } },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; nextRunAt: number };
    const dueNow = created.nextRunAt + 1_000;

    const scheduler = createScheduler(
      { ...svcOf(s.ctx), isCoordinatorThreadActive: undefined },
      { tickMs: 60_000 },
    );
    const tickPromise = scheduler.tick(dueNow);

    await new Promise((r) => setTimeout(r, 60));
    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'webhook',
      prompt: 'check webhook',
      enabled: true,
      rotateWebhook: true,
      triggerSpec: { wait: { timeoutMs: 600_000 } },
    });
    expect(putRes.status).toBe(200);
    const updated = (await putRes.json()) as { enabled: boolean; nextRunAt: number };
    expect(updated.enabled).toBe(true);
    expect(updated.nextRunAt).not.toBe(created.nextRunAt);

    await tickPromise;

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(true);
    expect(after?.nextRunAt).toBe(updated.nextRunAt);
  });

  test('precheck skip on once schedule does not clear concurrent PUT reschedule', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app);
    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'once-cas-5884',
      spec: 'repro',
    });
    expect(todoRes.status).toBe(201);
    const todoRow = (await todoRes.json()) as { id: string };

    const initialAt = Date.now() + 60_000;
    const createRes = await req(s.app, 'POST', '/api/schedules', {
      teamId: s.ctx.team.id,
      todoId: todoRow.id,
      kind: 'once',
      at: initialAt,
      prompt: 'once check',
      precheckCommand: 'sleep 0.25 && exit 1',
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; nextRunAt: number };
    const dueNow = created.nextRunAt + 1_000;

    const scheduler = createScheduler(
      { ...svcOf(s.ctx), isCoordinatorThreadActive: undefined },
      { tickMs: 60_000 },
    );
    const tickPromise = scheduler.tick(dueNow);

    await new Promise((r) => setTimeout(r, 60));
    const rescheduledAt = dueNow + 3_600_000;
    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'once',
      at: rescheduledAt,
      prompt: 'once check',
      enabled: true,
    });
    expect(putRes.status).toBe(200);
    const updated = (await putRes.json()) as { nextRunAt: number };

    await tickPromise;

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(true);
    expect(after?.nextRunAt).toBe(updated.nextRunAt);
  });
});
