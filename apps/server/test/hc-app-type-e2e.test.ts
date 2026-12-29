import { serve } from '@hono/node-server';
import { hc } from 'hono/client';
import { describe, expect, it } from 'vitest';
import type { AppType } from '../src/system/app.js';
import { bootServer } from './helpers.js';

describe('hc<AppType> end-to-end HTTP + SQLite contract', () => {
  it('round-trips typed GET, POST, PUT, PATCH, and DELETE requests against a live server', async () => {
    const s = bootServer();
    const server = serve({ fetch: s.app.fetch, hostname: '127.0.0.1', port: 0 });
    try {
      await new Promise<void>((resolve) => {
        server.once('listening', () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Expected TCP address from ephemeral server');
      }
      const client = hc<AppType>(`http://127.0.0.1:${address.port}`);

      const meRes = await client.api.user.me.$get();
      expect(meRes.status).toBe(200);
      const me = await meRes.json();
      expect(me.id).toBeTruthy();

      const teamsRes = await client.api.teams.$get();
      expect(teamsRes.status).toBe(200);
      const teams = await teamsRes.json();
      expect(teams.length).toBeGreaterThan(0);
      const teamId = teams[0]?.id ?? '';

      const putDraftRes = await client.api.teams[':id'].drafts[':scope'].$put({
        param: { id: teamId, scope: 'chief' },
        json: { content: 'hello hc rpc' },
      });
      expect(putDraftRes.status).toBe(200);
      const putDraft = await putDraftRes.json();
      expect(putDraft.content).toBe('hello hc rpc');

      const getDraftRes = await client.api.teams[':id'].drafts[':scope'].$get({
        param: { id: teamId, scope: 'chief' },
      });
      expect(getDraftRes.status).toBe(200);
      const getDraft = await getDraftRes.json();
      expect(getDraft.content).toBe('hello hc rpc');

      const todosRes = await client.api.todos.$get({ query: { teamId } });
      expect(todosRes.status).toBe(200);
      const todos = await todosRes.json();
      expect(Array.isArray(todos)).toBe(true);

      const projRes = await client.api.projects.$post({
        json: { name: 'hc-e2e-proj', teamId },
      });
      expect(projRes.status).toBe(201);
      const proj = await projRes.json();

      const todoRes = await client.api.projects[':id'].todos.$post({
        param: { id: proj.id },
        json: { title: 'hc-e2e-todo', spec: 'verify hc rpc' },
      });
      expect(todoRes.status).toBe(201);
      const createdTodo = await todoRes.json();

      const schedRes = await client.api.schedules.$post({
        json: {
          todoId: createdTodo.id,
          kind: 'once',
          at: Date.now() + 3_600_000,
          tz: 'UTC',
        },
      });
      expect(schedRes.status).toBe(201);
      const sched = await schedRes.json();
      expect(sched.todoId).toBe(createdTodo.id);

      const patchSchedRes = await client.api.schedules[':id'].$patch({
        param: { id: sched.id },
        json: { enabled: false },
      });
      expect(patchSchedRes.status).toBe(200);
      const patchedSched = await patchSchedRes.json();
      expect(patchedSched.enabled).toBe(false);

      const delSchedRes = await client.api.schedules[':id'].$delete({
        param: { id: sched.id },
      });
      expect(delSchedRes.status).toBe(204);

      const delTodoRes = await client.api.todos[':id'].$delete({
        param: { id: createdTodo.id },
      });
      expect(delTodoRes.status).toBe(204);
    } finally {
      server.close();
    }
  });
});
