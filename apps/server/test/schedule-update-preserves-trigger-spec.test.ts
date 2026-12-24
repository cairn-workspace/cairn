import type { ScheduleTriggerSpec } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { project as projectTable, todo as todoTable } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

function setupTodo() {
  const s = bootServer();
  const now = Date.now();
  s.db
    .insert(projectTable)
    .values({ id: 'proj-1', teamId: s.team.id, name: 'QA Automation Project' })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: 'todo-1',
      seqNum: 1,
      teamId: s.team.id,
      projectId: 'proj-1',
      title: 'Release Webhook Check',
      phaseAt: now,
    })
    .run();
  return s;
}

describe('PUT /api/schedules/:id triggerSpec preservation', () => {
  test('updating webhook prompt or rotating webhook without triggerSpec preserves filter and wait', async () => {
    const s = setupTodo();
    const spec: ScheduleTriggerSpec = {
      filter: { all: [{ path: 'status', equals: 'released' }] },
      wait: { timeoutMs: 60_000 },
    };

    const createRes = await req(s.app, 'POST', '/api/schedules', {
      todoId: 'todo-1',
      projectId: 'proj-1',
      kind: 'webhook',
      tz: 'Asia/Shanghai',
      prompt: 'Handle release webhook',
      enabled: true,
      triggerSpec: spec,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      triggerSpec: ScheduleTriggerSpec | null;
      webhookUrl: string;
    };
    expect(created.triggerSpec).toEqual(spec);

    const updateRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      todoId: 'todo-1',
      projectId: 'proj-1',
      kind: 'webhook',
      tz: 'Asia/Shanghai',
      prompt: 'Handle release webhook v2',
      enabled: true,
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as {
      triggerSpec: ScheduleTriggerSpec | null;
    };
    expect(updated.triggerSpec).toEqual(spec);

    const rotateRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      todoId: 'todo-1',
      projectId: 'proj-1',
      kind: 'webhook',
      tz: 'Asia/Shanghai',
      prompt: 'Handle release webhook v2',
      enabled: true,
      rotateWebhook: true,
    });
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as {
      triggerSpec: ScheduleTriggerSpec | null;
      webhookUrl: string;
    };
    expect(rotated.triggerSpec).toEqual(spec);

    const webhookPath = new URL(rotated.webhookUrl).pathname;
    const hookRes = await req(s.app, 'POST', webhookPath, { status: 'draft' });
    expect(hookRes.status).toBe(202);
    expect(await hookRes.json()).toMatchObject({ result: 'ignored' });
  });

  test('switching from event to webhook without triggerSpec clears event triggerSpec', async () => {
    const s = setupTodo();
    const createRes = await req(s.app, 'POST', '/api/schedules', {
      todoId: 'todo-1',
      projectId: 'proj-1',
      kind: 'event',
      tz: 'Asia/Shanghai',
      prompt: 'Handle build event',
      enabled: true,
      triggerSpec: {
        topic: 'todo.build.completed',
        filter: { all: [{ path: 'branch', equals: 'main' }] },
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const updateRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      todoId: 'todo-1',
      projectId: 'proj-1',
      kind: 'webhook',
      tz: 'Asia/Shanghai',
      prompt: 'Switched to webhook',
      enabled: true,
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as {
      kind: string;
      triggerSpec: ScheduleTriggerSpec | null;
    };
    expect(updated.kind).toBe('webhook');
    expect(updated.triggerSpec).toBeNull();
  });
});
