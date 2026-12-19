import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { schedule as scheduleTable, todo } from '../src/db/schema.js';
import { executeAutomationsTool } from '../src/services/schedules/automations-tool.js';
import {
  createSchedule,
  deleteSchedule,
  setScheduleEnabled,
} from '../src/services/schedules/schedules.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot(opts?: Parameters<typeof bootServer>[0]) {
  const s = bootServer(opts);
  insertMachine(s);
  servers.push(s);
  return s;
}
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function makeTodo(s: TestServer, title: string) {
  const projectId = await postProject(s.app, `proj-${title}`);
  const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title,
    spec: 'run',
  });
  const { id } = (await res.json()) as { id: string };
  return { projectId, todoId: id };
}

function hook(s: TestServer, token: string, deliveryId?: string) {
  return s.app.request(`/api/webhook/schedule/${token}`, {
    method: 'POST',
    headers: deliveryId !== undefined ? { 'x-cairn-delivery': deliveryId } : {},
  });
}

function stored(s: TestServer, id: string) {
  return s.db.select().from(scheduleTable).where(eq(scheduleTable.id, id)).get();
}

function quarterAligned(ms: number): number {
  return Math.floor(ms / 900_000) * 900_000;
}

describe('webhook schedule intake (seq 31)', () => {
  test('a disabled webhook schedule answers ignored and writes nothing', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'hooked-off');
    const created = await req(s.app, 'POST', '/api/schedules', { todoId, kind: 'webhook' });
    const body = (await created.json()) as { id: string; webhookToken: string };
    expect(
      (
        await req(s.app, 'PATCH', `/api/schedules/${body.id}`, {
          enabled: false,
        })
      ).status,
    ).toBe(200);
    const res = await hook(s, body.webhookToken, 'del-off');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ result: 'ignored', deliveryId: 'del-off' });
    expect(stored(s, body.id)).toMatchObject({
      nextRunAt: null,
      webhookLastUsedAt: null,
      webhookDeliveries: [],
    });
  });

  test('a webhook schedule on an archived todo answers ignored', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'hooked-arch');
    const created = await req(s.app, 'POST', '/api/schedules', { todoId, kind: 'webhook' });
    const body = (await created.json()) as { id: string; webhookToken: string };
    s.db.update(todo).set({ archivedAt: Date.now() }).where(eq(todo.id, todoId)).run();
    const res = await hook(s, body.webhookToken, 'del-arch');
    expect(await res.json()).toEqual({ result: 'ignored', deliveryId: 'del-arch' });
    expect(stored(s, body.id)?.nextRunAt).toBeNull();
  });

  test('an unknown webhook token is 401', async () => {
    const s = boot();
    const res = await hook(s, 'cairn-wh-not-a-real-token', 'del-x');
    expect(res.status).toBe(401);
  });

  test('the webhook path answers without the session token while other api routes stay walled', async () => {
    const s = boot({ authToken: 'hook-secret' });
    const authed = (method: string, path: string, body: unknown) =>
      s.app.request(path, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer hook-secret',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    const project = await authed('POST', '/api/projects', { name: 'hooked-auth' });
    const { id: projectId } = (await project.json()) as { id: string };
    const created = await authed('POST', `/api/projects/${projectId}/todos`, {
      title: 'hooked-auth',
      spec: 'run',
    });
    const { id: todoId } = (await created.json()) as { id: string };
    expect(
      (
        await s.app.request('/api/schedules', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ todoId, kind: 'webhook' }),
        })
      ).status,
    ).toBe(401);
    const record = createSchedule(
      s.svc,
      { todoId, kind: 'webhook', teamId: s.team.id, createdBy: s.user.id },
      { webhookToken: 'cairn-wh-svc-token-for-auth-test' },
    );
    const res = await hook(s, 'cairn-wh-svc-token-for-auth-test', 'del-auth');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ result: 'fired', deliveryId: 'del-auth' });
    expect(stored(s, record.id)?.nextRunAt).not.toBeNull();
  });
});

describe('trigger claim races and isolation (seq 31 review)', () => {
  test('worker schedule_create refuses to overwrite a trigger schedule', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'guard-routine');
    const record = createSchedule(
      s.svc,
      { todoId, kind: 'webhook', teamId: s.team.id, createdBy: s.user.id },
      { webhookToken: 'cairn-wh-guarded-token' },
    );
    const todoRow = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
    expect(() =>
      executeAutomationsTool(
        s.svc as never,
        {
          action: 'create',
          target: { currentTodo: true },
          trigger: { kind: 'once', at: Date.now() + 30 * 60_000 },
          prompt: 'check in',
        },
        {
          teamId: s.team.id,
          createdBy: 'worker:test',
          currentTodoId: todoRow!.id,
          workerOnly: true,
        },
      ),
    ).toThrowError(/already has an automation/);
    const row = stored(s, record.id);
    expect(row?.webhookTokenHash).not.toBeNull();
    expect(row?.kind).toBe('webhook');
  });

  test('schedule_update with a cadence clears trigger-only columns', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'rekind');
    const record = createSchedule(
      s.svc,
      { todoId, kind: 'webhook', teamId: s.team.id, createdBy: s.user.id },
      { webhookToken: 'cairn-wh-rekind-token' },
    );
    const todoRow = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
    executeAutomationsTool(
      s.svc as never,
      {
        action: 'update',
        id: record.id,
        trigger: { kind: 'once', at: Date.now() + 30 * 60_000 },
      },
      {
        teamId: s.team.id,
        createdBy: 'worker:test',
        currentTodoId: todoRow!.id,
        workerOnly: true,
      },
    );
    const row = stored(s, record.id);
    expect(row?.kind).toBe('once');
    expect(row?.webhookTokenHash).toBeNull();
    expect(row?.webhookMasked).toBeNull();
    expect(row?.webhookDeliveries).toBeNull();
    expect(row?.webhookLastUsedAt).toBeNull();
    expect(row?.triggerSpec).toBeNull();
    expect(row?.nextRunAt).not.toBeNull();
  });

  test('schedule enable and delete are scoped to the owning team', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'team-scope');
    const record = createSchedule(s.svc, {
      todoId,
      kind: 'once',
      at: quarterAligned(Date.now() + 60 * 60_000),
      tz: 'UTC',
      teamId: s.team.id,
      createdBy: s.user.id,
    });
    expect(setScheduleEnabled(s.svc, record.id, { enabled: false }, 'other-team')).toBeNull();
    expect(stored(s, record.id)?.enabled).toBe(true);
    expect(deleteSchedule({ ...s.svc, user: s.user }, record.id, 'other-team')).toBe(false);
    expect(stored(s, record.id)).toBeDefined();
    expect(deleteSchedule({ ...s.svc, user: s.user }, record.id, s.team.id)).toBe(true);
  });
});

describe('editing an existing schedule preserves identity, history and webhook token', () => {
  test('updating a webhook schedule prompt keeps id, run history, and working webhook token', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'hook-edit-keep');
    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'webhook',
      prompt: 'initial prompt',
    });
    expect(created.status).toBe(201);
    const initial = (await created.json()) as {
      id: string;
      createdAt: number | null;
      webhookMasked: string | null;
      webhookToken: string;
    };

    expect((await hook(s, initial.webhookToken, 'del-before')).status).toBe(202);
    const lastRunAt = Date.now() - 60_000;
    s.db
      .update(scheduleTable)
      .set({
        lastRunAt,
        lastRunStatus: 'completed',
        lastRunError: 'previous note',
      })
      .where(eq(scheduleTable.id, initial.id))
      .run();
    const beforeRow = stored(s, initial.id)!;

    const updatedRes = await req(s.app, 'PUT', `/api/schedules/${initial.id}`, {
      todoId,
      kind: 'webhook',
      prompt: 'updated prompt',
      enabled: true,
    });
    expect(updatedRes.status).toBe(200);
    const updated = (await updatedRes.json()) as {
      id: string;
      createdAt: number | null;
      prompt: string;
      lastRunAt: number | null;
      lastRunStatus: string | null;
      lastRunError: string | null;
      webhookMasked: string | null;
      webhookLastUsedAt: number | null;
      webhookToken?: string;
      webhookUrl?: string;
    };
    expect(updated.id).toBe(initial.id);
    expect(updated.createdAt).toBe(beforeRow.createdAt);
    expect(updated.prompt).toBe('updated prompt');
    expect(updated.lastRunAt).toBe(lastRunAt);
    expect(updated.lastRunStatus).toBe('completed');
    expect(updated.lastRunError).toBe('previous note');
    expect(updated.webhookMasked).toBe(beforeRow.webhookMasked);
    expect(updated.webhookLastUsedAt).toBe(beforeRow.webhookLastUsedAt);
    expect(updated.webhookToken).toBeUndefined();
    expect(updated.webhookUrl).toBeUndefined();

    const afterRow = stored(s, initial.id)!;
    expect(afterRow.webhookTokenHash).toBe(beforeRow.webhookTokenHash);
    expect(afterRow.webhookDeliveries).toEqual(['del-before']);

    const stillWorks = await hook(s, initial.webhookToken, 'del-after');
    expect(stillWorks.status).toBe(202);
    expect(await stillWorks.json()).toEqual({ result: 'fired', deliveryId: 'del-after' });
  });

  test('rotateWebhook: true replaces the webhook token, invalidates the old one, and preserves run history', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'hook-edit-rotate');
    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'webhook',
      prompt: 'keep me',
    });
    const initial = (await created.json()) as {
      id: string;
      webhookMasked: string | null;
      webhookToken: string;
    };
    expect((await hook(s, initial.webhookToken, 'del-1')).status).toBe(202);
    const lastRunAt = Date.now() - 120_000;
    s.db
      .update(scheduleTable)
      .set({ lastRunAt, lastRunStatus: 'failed', lastRunError: 'timeout' })
      .where(eq(scheduleTable.id, initial.id))
      .run();
    const beforeRow = stored(s, initial.id)!;

    const rotatedRes = await req(s.app, 'PUT', `/api/schedules/${initial.id}`, {
      todoId,
      kind: 'webhook',
      prompt: 'keep me',
      rotateWebhook: true,
    });
    expect(rotatedRes.status).toBe(200);
    const rotated = (await rotatedRes.json()) as {
      id: string;
      createdAt: number | null;
      lastRunAt: number | null;
      lastRunStatus: string | null;
      lastRunError: string | null;
      webhookMasked: string | null;
      webhookLastUsedAt: number | null;
      webhookToken?: string;
      webhookUrl?: string;
    };
    expect(rotated.id).toBe(initial.id);
    expect(rotated.createdAt).toBe(beforeRow.createdAt);
    expect(rotated.lastRunAt).toBe(lastRunAt);
    expect(rotated.lastRunStatus).toBe('failed');
    expect(rotated.lastRunError).toBe('timeout');
    expect(rotated.webhookToken).toMatch(/^cairn-wh-/);
    expect(rotated.webhookToken).not.toBe(initial.webhookToken);
    expect(rotated.webhookUrl).toContain(`/api/webhook/schedule/${rotated.webhookToken}`);
    expect(rotated.webhookMasked).not.toBe(initial.webhookMasked);
    expect(rotated.webhookLastUsedAt).toBeNull();

    const afterRow = stored(s, initial.id)!;
    expect(afterRow.webhookTokenHash).not.toBe(beforeRow.webhookTokenHash);
    expect(afterRow.webhookDeliveries).toEqual([]);

    expect((await hook(s, initial.webhookToken, 'del-old')).status).toBe(401);
    const fresh = await hook(s, rotated.webhookToken as string, 'del-new');
    expect(fresh.status).toBe(202);
    expect(await fresh.json()).toEqual({ result: 'fired', deliveryId: 'del-new' });
  });

  test('switching between webhook and cron clears or issues the webhook token while keeping id and history', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'hook-edit-switch');
    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'webhook',
      prompt: 'first',
    });
    const initial = (await created.json()) as { id: string; webhookToken: string };
    const lastRunAt = Date.now() - 30_000;
    s.db
      .update(scheduleTable)
      .set({ lastRunAt, lastRunStatus: 'completed', lastRunError: null })
      .where(eq(scheduleTable.id, initial.id))
      .run();

    const toCronRes = await req(s.app, 'PUT', `/api/schedules/${initial.id}`, {
      todoId,
      kind: 'cron',
      cron: '0 9 * * *',
      tz: 'UTC',
      prompt: 'now cron',
    });
    expect(toCronRes.status).toBe(200);
    const toCron = (await toCronRes.json()) as {
      id: string;
      kind: string;
      cron: string | null;
      lastRunAt: number | null;
      lastRunStatus: string | null;
      webhookMasked: string | null;
      webhookToken?: string;
      webhookUrl?: string;
    };
    expect(toCron.id).toBe(initial.id);
    expect(toCron.kind).toBe('cron');
    expect(toCron.cron).toBe('0 9 * * *');
    expect(toCron.lastRunAt).toBe(lastRunAt);
    expect(toCron.lastRunStatus).toBe('completed');
    expect(toCron.webhookMasked).toBeNull();
    expect(toCron.webhookToken).toBeUndefined();
    expect(toCron.webhookUrl).toBeUndefined();
    expect(stored(s, initial.id)?.webhookTokenHash).toBeNull();
    expect((await hook(s, initial.webhookToken, 'del-revoked')).status).toBe(401);

    const backToWebhookRes = await req(s.app, 'PUT', `/api/schedules/${initial.id}`, {
      todoId,
      kind: 'webhook',
      prompt: 'back to hook',
    });
    expect(backToWebhookRes.status).toBe(200);
    const backToWebhook = (await backToWebhookRes.json()) as {
      id: string;
      lastRunAt: number | null;
      webhookToken?: string;
      webhookUrl?: string;
    };
    expect(backToWebhook.id).toBe(initial.id);
    expect(backToWebhook.lastRunAt).toBe(lastRunAt);
    expect(backToWebhook.webhookToken).toMatch(/^cairn-wh-/);
    expect(backToWebhook.webhookToken).not.toBe(initial.webhookToken);
    expect(backToWebhook.webhookUrl).toContain(
      `/api/webhook/schedule/${backToWebhook.webhookToken}`,
    );
    expect((await hook(s, backToWebhook.webhookToken as string, 'del-fresh')).status).toBe(202);
  });

  test('updating an unknown schedule returns 404 and moving todoId or rotating non-webhook returns 400', async () => {
    const s = boot();
    const { todoId } = await makeTodo(s, 'hook-edit-guard');
    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'webhook',
    });
    const initial = (await created.json()) as { id: string };

    expect((await req(s.app, 'PUT', '/api/schedules/missing-id', { kind: 'webhook' })).status).toBe(
      404,
    );
    expect(
      (
        await req(s.app, 'PUT', `/api/schedules/${initial.id}`, {
          todoId: 'other-todo',
          kind: 'webhook',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req(s.app, 'PUT', `/api/schedules/${initial.id}`, {
          todoId,
          kind: 'cron',
          cron: '0 9 * * *',
          rotateWebhook: true,
        })
      ).status,
    ).toBe(400);
  });
});
