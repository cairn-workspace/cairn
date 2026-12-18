import { todoRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

describe('todo writes on archived and closed tasks', () => {
  test('an explicitly archived task refuses PATCH; a closed task can still be reopened', async () => {
    const s: TestServer = bootServer();
    servers.push(s);
    const projectId = await postProject(s.app, 'todos', { localPath: '/tmp/cairn-todos' });
    const make = async () =>
      todoRecordSchema.parse(
        await (
          await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'a', spec: 'x' })
        ).json(),
      );
    const archived = await make();
    await req(s.app, 'POST', `/api/todos/${archived.id}/archive`);
    const refused = await req(s.app, 'PATCH', `/api/todos/${archived.id}`, { phase: 'done' });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { reason?: string }).reason).toBe('task-archived');

    const closed = await make();
    expect((await req(s.app, 'PATCH', `/api/todos/${closed.id}`, { phase: 'closed' })).status).toBe(
      200,
    );
    const reopened = await req(s.app, 'PATCH', `/api/todos/${closed.id}`, { phase: 'todo' });
    expect(reopened.status).toBe(200);
    const stillArchivedRename = await req(s.app, 'PATCH', `/api/todos/${archived.id}`, {
      title: 'z',
    });
    expect(stillArchivedRename.status).toBe(409);
  });

  test('DELETE /api/todos/:id publishes todo.deleted on the team stream', async () => {
    const s: TestServer = bootServer();
    servers.push(s);
    const projectId = await postProject(s.app, 'todos-delete', {
      localPath: '/tmp/cairn-todos-del',
    });
    const created = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'del me', spec: 'x' })
      ).json(),
    );
    const frames: unknown[] = [];
    const unsub = s.hub.subscribe(s.team.id, {
      send: async (payload) => {
        frames.push(payload);
      },
    });
    try {
      const res = await req(s.app, 'DELETE', `/api/todos/${created.id}`);
      expect(res.status).toBe(204);
      expect(frames).toContainEqual({ type: 'todo.deleted', todoId: created.id });
    } finally {
      unsub();
    }
  });
});
