import { todoRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

describe('resource routes validate numerics and bodies', () => {
  test('schedule runs: foreign or missing schedule 404, valid limit 200, bad limit 400', async () => {
    const s = bootServer();
    servers.push(s);
    const projectId = await postProject(s.app, 'res', { localPath: '/tmp/cairn-res' });
    const todo = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 't', spec: 's' })
      ).json(),
    );
    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId: todo.id,
      kind: 'daily',
      at: Date.now() + 3_600_000,
      tz: 'Asia/Shanghai',
    });
    const { id } = (await created.json()) as { id: string };
    expect((await req(s.app, 'GET', `/api/schedules/${id}/runs`)).status).toBe(404);
    expect((await req(s.app, 'GET', '/api/schedules/deliveries?limit=5')).status).toBe(200);
    expect((await req(s.app, 'GET', '/api/schedules/deliveries')).status).toBe(200);
    expect((await req(s.app, 'GET', '/api/schedules/deliveries?limit=1.5')).status).toBe(400);
  });

  test('runtime update: a machineId in the body is honoured, malformed JSON is 400', async () => {
    const s = bootServer();
    servers.push(s);
    const base = `/api/teams/${s.team.id}/providers/runtimes`;
    const post = (url: string, body: string) =>
      s.app.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    const unknownMachine = await post(`${base}/claude-code/update`, '{"machineId":"nope"}');
    expect(unknownMachine.status).toBe(404);
    expect((await post(`${base}/claude-code/update`, '{bad')).status).toBe(400);
    expect((await post(`${base}/check-updates`, '{bad')).status).toBe(400);
  });
});
