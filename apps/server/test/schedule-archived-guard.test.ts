import { automationsToolInputSchema, scheduleRecordSchema, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefThread,
  schedule as scheduleTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { executeAutomationsTool } from '../src/services/schedules/automations-tool.js';
import { deleteSchedule, pauseSchedule } from '../src/services/schedules/schedules.js';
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

  test('DELETE /api/schedules/:id and automations delete/pause reject archived projects with 409 and succeed after unarchive', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'archived-proj');
    const todoDoc = await createTodo(s, projectId);
    const todoSched = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: todoDoc.id,
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    insertChiefThread(s, 'ct-proj-sched', projectId);
    const threadSched = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          chiefThreadId: 'ct-proj-sched',
          prompt: '项目巡检',
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    insertChiefThread(s, 'ct-global-sched', null);
    const globalSched = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          chiefThreadId: 'ct-global-sched',
          prompt: '全局巡检',
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    expect((await req(s.app, 'POST', `/api/projects/${projectId}/archive`, {})).status).toBe(200);

    const expectedError = `project ${projectId} is archived; unarchive it before changing it`;

    const delTodoRes = await req(s.app, 'DELETE', `/api/schedules/${todoSched.id}`);
    expect(delTodoRes.status).toBe(409);
    expect(((await delTodoRes.json()) as { error: string }).error).toBe(expectedError);
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, todoSched.id)).get(),
    ).toBeDefined();

    const delThreadRes = await req(s.app, 'DELETE', `/api/schedules/${threadSched.id}`);
    expect(delThreadRes.status).toBe(409);
    expect(((await delThreadRes.json()) as { error: string }).error).toBe(expectedError);
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, threadSched.id)).get(),
    ).toBeDefined();

    s.db
      .update(scheduleTable)
      .set({ projectId: null })
      .where(eq(scheduleTable.id, threadSched.id))
      .run();
    const delLegacyNullProjRes = await req(s.app, 'DELETE', `/api/schedules/${threadSched.id}`);
    expect(delLegacyNullProjRes.status).toBe(409);
    expect(((await delLegacyNullProjRes.json()) as { error: string }).error).toBe(expectedError);

    expect(deleteSchedule({ ...s.svc, user: s.user }, todoSched.id, 'other-team')).toBe(false);

    const toolCtx = { teamId: s.team.id, createdBy: s.user.id };
    expect(() =>
      executeAutomationsTool(s.svc as never, { action: 'delete', id: todoSched.id }, toolCtx),
    ).toThrowError(new HttpError(409, expectedError));
    expect(() =>
      executeAutomationsTool(s.svc as never, { action: 'pause', id: todoSched.id }, toolCtx),
    ).toThrowError(new HttpError(409, expectedError));
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, todoSched.id)).get(),
    ).toBeDefined();

    const delGlobalRes = await req(s.app, 'DELETE', `/api/schedules/${globalSched.id}`);
    expect(delGlobalRes.status).toBe(204);

    expect((await req(s.app, 'POST', `/api/projects/${projectId}/unarchive`, {})).status).toBe(200);

    expect((await req(s.app, 'DELETE', `/api/schedules/${todoSched.id}`)).status).toBe(204);
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, todoSched.id)).get(),
    ).toBeUndefined();
    expect((await req(s.app, 'DELETE', `/api/schedules/${threadSched.id}`)).status).toBe(204);
    expect(
      s.db.select().from(scheduleTable).where(eq(scheduleTable.id, threadSched.id)).get(),
    ).toBeUndefined();
  });

  test('DELETE /api/schedules/:id allows deleting schedules of archived todo/thread when project is active', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'active-proj');
    const todoDoc = await createTodo(s, projectId);
    const todoSched = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: todoDoc.id,
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    insertChiefThread(s, 'ct-archived-del', projectId);
    const threadSched = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          chiefThreadId: 'ct-archived-del',
          prompt: '巡检',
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
    s.db
      .update(chiefThread)
      .set({ archivedAt: Date.now() })
      .where(eq(chiefThread.id, 'ct-archived-del'))
      .run();

    expect((await req(s.app, 'DELETE', `/api/schedules/${todoSched.id}`)).status).toBe(204);
    expect((await req(s.app, 'DELETE', `/api/schedules/${threadSched.id}`)).status).toBe(204);
  });

  test('archived projects enforce read-only across every automationsToolInputSchema action', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'matrix-archived-proj');
    const primaryTodo = await createTodo(s, projectId, '主定时任务');
    const spareTodo = await createTodo(s, projectId, '备用创建目标');
    const sched = scheduleRecordSchema.parse(
      await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: primaryTodo.id,
          kind: 'daily',
          at: Date.now() + 3_600_000,
          tz: TZ,
        })
      ).json(),
    );

    expect((await req(s.app, 'POST', `/api/projects/${projectId}/archive`, {})).status).toBe(200);

    type ToolAction =
      (typeof automationsToolInputSchema)['options'][number]['shape']['action']['value'];
    const allActions = automationsToolInputSchema.options.map((opt) => opt.shape.action.value);
    const readActions = new Set<ToolAction>(['list', 'get', 'runs']);
    const payloadByAction: Record<ToolAction, unknown> = {
      list: { action: 'list' },
      get: { action: 'get', id: sched.id },
      runs: { action: 'runs', id: sched.id },
      create: {
        action: 'create',
        target: { todoId: spareTodo.id },
        trigger: { kind: 'daily', at: Date.now() + 3_600_000, tz: TZ },
        prompt: 'archived create should fail',
      },
      update: { action: 'update', id: sched.id, prompt: 'archived update should fail' },
      pause: { action: 'pause', id: sched.id, reason: 'manual pause' },
      resume: { action: 'resume', id: sched.id },
      delete: { action: 'delete', id: sched.id },
      run_now: { action: 'run_now', id: sched.id },
    };

    const ctx = { teamId: s.team.id, createdBy: s.user.id };
    for (const action of allActions) {
      const payload = payloadByAction[action];
      if (readActions.has(action)) {
        expect(() => executeAutomationsTool(s.svc as never, payload, ctx)).not.toThrow();
        continue;
      }
      let caught: unknown;
      try {
        executeAutomationsTool(s.svc as never, payload, ctx);
      } catch (err) {
        caught = err;
      }
      expect(
        caught,
        `mutating action ${action} must reject archived project with 409`,
      ).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(409);
    }

    const row = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, sched.id)).get();
    expect(row).toBeDefined();
    expect(row?.enabled).toBe(true);
  });

  test('DELETE /api/schedules/:id rejects schedules belonging to an archived project with 409', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'archived-proj');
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

    const archiveRes = await req(s.app, 'POST', `/api/projects/${projectId}/archive`);
    expect(archiveRes.status).toBe(200);

    const deleteArchivedRes = await req(s.app, 'DELETE', `/api/schedules/${created.id}`);
    expect(deleteArchivedRes.status).toBe(409);

    const stillPresent = s.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, created.id))
      .get();
    expect(stillPresent).toBeDefined();

    const unarchiveRes = await req(s.app, 'POST', `/api/projects/${projectId}/unarchive`);
    expect(unarchiveRes.status).toBe(200);

    const deleteActiveRes = await req(s.app, 'DELETE', `/api/schedules/${created.id}`);
    expect(deleteActiveRes.status).toBe(204);
    const gone = s.db.select().from(scheduleTable).where(eq(scheduleTable.id, created.id)).get();
    expect(gone).toBeUndefined();
  });
});
