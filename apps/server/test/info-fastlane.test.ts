import { INFO_OUTPUT_KINDS, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { build as buildTable, todo as todoTable } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

const servers: Array<ReturnType<typeof bootServer>> = [];
afterAll(() => {
  for (const server of servers) server.dispose();
});

describe('#1626 info cards', () => {
  test('the finer non-code kinds round-trip through the todo API', async () => {
    const server = bootServer();
    servers.push(server);
    const project = await req(server.app, 'POST', '/api/projects', { name: 'kinds' });
    const projectId = ((await project.json()) as { id: string }).id;
    for (const output of INFO_OUTPUT_KINDS) {
      const created = await req(server.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: `${output} card`,
        spec: 'deliverable',
        output,
      });
      expect(created.status).toBe(201);
      const todoId = ((await created.json()) as { id: string }).id;
      const fetched = await req(server.app, 'GET', `/api/todos/${todoId}`);
      expect(fetched.status).toBe(200);
      expect(todoRecordSchema.parse(await fetched.json()).output).toBe(output);

      const buildId = `${output}-build-1`;
      server.db
        .insert(buildTable)
        .values({
          id: buildId,
          todoId,
          withPlan: false,
          triggerSource: 'user',
          changes: null,
          createdAt: Date.now(),
        })
        .run();
      server.db
        .update(todoTable)
        .set({ phase: 'done', latestBuildId: buildId })
        .where(eq(todoTable.id, todoId))
        .run();
    }
  });

  test('an unknown output kind is rejected at create', async () => {
    const server = bootServer();
    servers.push(server);
    const project = await req(server.app, 'POST', '/api/projects', { name: 'bad-kind' });
    const projectId = ((await project.json()) as { id: string }).id;
    const created = await req(server.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'media card',
      spec: 'deliverable',
      output: 'media',
    });
    expect(created.status).toBe(400);
  });
});
