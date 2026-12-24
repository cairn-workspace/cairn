import { scheduleRecordSchema, todoRecordSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const TZ = 'Asia/Shanghai';
const servers: TestServer[] = [];

function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupTodo() {
  const s = boot();
  const projectId = await postProject(s.app, 'disabled-schedule-validation');
  const todoDoc = todoRecordSchema.parse(
    await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Schedule validation target',
        spec: 'Validate schedule',
      })
    ).json(),
  );
  return { ...s, projectId, todoDoc };
}

describe('disabled schedule nextRunAt and cron validation (#5768)', () => {
  test('POST /api/schedules with enabled=false stores nextRunAt as null while still validating cron', async () => {
    const { app, todoDoc } = await setupTodo();

    const invalidRes = await req(app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'cron',
      cron: 'not-a-valid-cron-at-all',
      tz: TZ,
      enabled: false,
    });
    expect(invalidRes.status).toBe(400);

    const createRes = await req(app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'cron',
      cron: '*/15 * * * *',
      tz: TZ,
      enabled: false,
    });
    expect(createRes.status).toBe(201);
    const created = scheduleRecordSchema.parse(await createRes.json());
    expect(created.enabled).toBe(false);
    expect(created.nextRunAt).toBeNull();
  });

  test('PUT /api/schedules/:id rejects invalid cron even when schedule is paused or being paused', async () => {
    const { app, todoDoc } = await setupTodo();

    const createRes = await req(app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'cron',
      cron: '*/15 * * * *',
      tz: TZ,
      enabled: false,
    });
    expect(createRes.status).toBe(201);
    const created = scheduleRecordSchema.parse(await createRes.json());

    const badPutPaused = await req(app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'cron',
      cron: 'not-a-valid-cron-at-all',
      tz: TZ,
    });
    expect(badPutPaused.status).toBe(400);

    const resumeRes = await req(app, 'PATCH', `/api/schedules/${created.id}`, {
      enabled: true,
    });
    expect(resumeRes.status).toBe(200);
    const resumed = scheduleRecordSchema.parse(await resumeRes.json());
    expect(resumed.enabled).toBe(true);
    expect(resumed.cron).toBe('*/15 * * * *');
    expect(resumed.nextRunAt).not.toBeNull();

    const badPutWhilePausing = await req(app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'cron',
      cron: 'not-a-valid-cron-at-all',
      tz: TZ,
      enabled: false,
    });
    expect(badPutWhilePausing.status).toBe(400);
  });

  test('POST/PUT with enabled=false validates once anchor and clears nextRunAt', async () => {
    const { app, todoDoc } = await setupTodo();
    const futureAt = Date.now() + 3_600_000;

    const createRes = await req(app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'once',
      at: futureAt,
      tz: TZ,
      enabled: false,
    });
    expect(createRes.status).toBe(201);
    const created = scheduleRecordSchema.parse(await createRes.json());
    expect(created.enabled).toBe(false);
    expect(created.nextRunAt).toBeNull();

    const missingAnchorPut = await req(app, 'PUT', `/api/schedules/${created.id}`, {
      kind: 'once',
      tz: TZ,
      enabled: false,
    });
    expect(missingAnchorPut.status).toBe(400);
  });
});
