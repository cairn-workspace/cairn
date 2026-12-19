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
});

describe('todo title length bounds', () => {
  test('POST /api/projects/:id/todos and PATCH /api/todos/:id reject titles longer than 200 chars and allow 200 chars', async () => {
    const s: TestServer = bootServer();
    servers.push(s);
    const projectId = await postProject(s.app, 'todo-title-bounds', {
      localPath: '/tmp/cairn-todo-title-bounds',
    });

    const tooLongCreate = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'A'.repeat(201),
      spec: 'overlong title',
    });
    expect(tooLongCreate.status).toBe(400);

    const fiveThousandCreate = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'A'.repeat(5000),
      spec: 'overlong title',
    });
    expect(fiveThousandCreate.status).toBe(400);

    const boundaryCreate = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'A'.repeat(200),
      spec: 'boundary title',
    });
    expect(boundaryCreate.status).toBe(201);
    const created = todoRecordSchema.parse(await boundaryCreate.json());
    expect(created.title).toBe('A'.repeat(200));

    const tooLongPatch = await req(s.app, 'PATCH', `/api/todos/${created.id}`, {
      title: 'B'.repeat(201),
    });
    expect(tooLongPatch.status).toBe(400);

    const boundaryPatch = await req(s.app, 'PATCH', `/api/todos/${created.id}`, {
      title: 'B'.repeat(200),
    });
    expect(boundaryPatch.status).toBe(200);
    const patched = todoRecordSchema.parse(await boundaryPatch.json());
    expect(patched.title).toBe('B'.repeat(200));
  });
});
