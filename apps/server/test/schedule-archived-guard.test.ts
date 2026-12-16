import { scheduleRecordSchema, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefThread,
  schedule as scheduleTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { pauseSchedule } from '../src/services/schedules.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const TZ = 'Asia/Shanghai';
const servers: TestServer[] = [];

function boot(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function createTodo(s: TestServer, projectId: string, title = '巡检任务') {
  const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title,
    spec: '执行巡检',
  });
  expect(res.status).toBe(201);
  return todoRecordSchema.parse(await res.json());
}

function insertChiefThread(s: TestServer, id: string, projectId: string | null) {
  const now = Date.now();
  const chiefId = `chief-${id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      teamId: s.team.id,
      userId: s.user.id,
      wakes: [],
      lastTurnAt: null,
      createdAt: now,
      tz: null,
    })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: 'Coordinator Thread',
      createdAt: now,
      updatedAt: now,
      lastTurnAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
      archivedAt: null,
    })
    .run();
}

describe('schedule archived target guards and runs 404', () => {
  test('POST /api/schedules rejects archived todo and archived chief thread with 409', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'active-proj');
    const todoDoc = await createTodo(s, projectId);
    s.db
      .update(todoTable)
      .set({ archivedAt: Date.now() })
      .where(eq(todoTable.id, todoDoc.id))
      .run();

    const todoRes = await req(s.app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'daily',
      at: Date.now() + 3_600_000,
      tz: TZ,
    });
    expect(todoRes.status).toBe(409);

    insertChiefThread(s, 'ct-archived', projectId);
    s.db
      .update(chiefThread)
      .set({ archivedAt: Date.now() })
      .where(eq(chiefThread.id, 'ct-archived'))
      .run();

    const threadRes = await req(s.app, 'POST', '/api/schedules', {
      chiefThreadId: 'ct-archived',
      prompt: '每日汇总',
      kind: 'daily',
      at: Date.now() + 3_600_000,
      tz: TZ,
    });
    expect(threadRes.status).toBe(409);
  });

  test('PUT and PATCH { enabled: true } reject schedules belonging to an archived todo', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'active-proj');
    const todoDoc = await createTodo(s, projectId);
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: todoDoc.id,
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    s.db
      .update(todoTable)
      .set({ archivedAt: Date.now() })
      .where(eq(todoTable.id, todoDoc.id))
      .run();
    pauseSchedule(s.svc, created.id, 'Task archived');

    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'hourly',
      at: Date.now() + 3_600_000,
      tz: TZ,
      enabled: true,
    });
    expect(putRes.status).toBe(409);

    const resumeRes = await req(s.app, 'PATCH', `/api/schedules/${created.id}`, {
      enabled: true,
    });
    expect(resumeRes.status).toBe(409);

    const row = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, created.id)).get();
    expect(row?.enabled).toBe(false);
    expect(row?.pausedReason).toBe('Task archived');

    const pauseRes = await req(s.app, 'PATCH', `/api/schedules/${created.id}`, {
      enabled: false,
    });
    expect(pauseRes.status).toBe(200);
  });

  test('PUT and PATCH { enabled: true } reject schedules belonging to an archived chief thread', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'active-proj');
    insertChiefThread(s, 'ct-sched', projectId);
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          chiefThreadId: 'ct-sched',
          prompt: '巡检',
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    s.db
      .update(chiefThread)
      .set({ archivedAt: Date.now() })
      .where(eq(chiefThread.id, 'ct-sched'))
      .run();
    pauseSchedule(s.svc, created.id, 'Thread archived');

    const putRes = await req(s.app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'hourly',
      at: Date.now() + 3_600_000,
      tz: TZ,
      prompt: '巡检',
      enabled: true,
    });
    expect(putRes.status).toBe(409);

    const resumeRes = await req(s.app, 'PATCH', `/api/schedules/${created.id}`, {
      enabled: true,
    });
    expect(resumeRes.status).toBe(409);
  });

  test('GET /api/schedules/:id/runs returns 404 for unknown schedule and 200 [] for existing', async () => {
    const s = boot();
    const missingRes = await req(s.app, 'GET', '/api/schedules/nonexistent-schedule-id/runs');
    expect(missingRes.status).toBe(404);

    const projectId = await postProject(s.app, 'active-proj');
    const todoDoc = await createTodo(s, projectId);
    const created = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: todoDoc.id,
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );
    const existingRes = await req(s.app, 'GET', `/api/schedules/${created.id}/runs`);
    expect(existingRes.status).toBe(200);
    expect(await existingRes.json()).toEqual([]);
  });
});
