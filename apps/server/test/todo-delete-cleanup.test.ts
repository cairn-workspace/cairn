import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, chief, message, todo } from '../src/db/schema.js';
import { bootServer, postProject, req } from './helpers.js';

describe('DELETE /api/todos/:id cleanup', () => {
  test('removes build messages and filters chief.watches for the deleted todo while preserving sibling todos', async () => {
    const s = bootServer();
    try {
      const now = Date.now();
      const projectId = await postProject(s.app, 'Todo Delete Cleanup');

      s.db
        .insert(todo)
        .values([
          {
            id: 'td-del',
            seqNum: 1,
            teamId: s.team.id,
            projectId,
            title: 'Todo To Delete',
            phaseAt: now,
            createdAt: now,
          },
          {
            id: 'td-keep',
            seqNum: 2,
            teamId: s.team.id,
            projectId,
            title: 'Todo To Keep',
            phaseAt: now,
            createdAt: now,
          },
        ])
        .run();

      s.db
        .insert(build)
        .values([
          {
            id: 'build-del',
            todoId: 'td-del',
            withPlan: false,
            triggerSource: 'manual',
            createdAt: now,
          },
          {
            id: 'build-keep',
            todoId: 'td-keep',
            withPlan: false,
            triggerSource: 'manual',
            createdAt: now,
          },
        ])
        .run();

      s.db
        .insert(message)
        .values([
          {
            id: 'msg-del',
            conversationId: 'build-del',
            role: 'user',
            content: 'orphan candidate',
            createdAt: now,
          },
          {
            id: 'msg-keep',
            conversationId: 'build-keep',
            role: 'user',
            content: 'keep me',
            createdAt: now,
          },
        ])
        .run();

      s.db
        .insert(chief)
        .values({
          id: 'chief-cleanup',
          userId: s.user.id,
          teamId: s.team.id,
          watches: [
            { todoId: 'td-del', addedAt: now },
            { todoId: 'td-keep', addedAt: now },
          ],
          createdAt: now,
        })
        .run();

      const res = await req(s.app, 'DELETE', '/api/todos/td-del');
      expect(res.status).toBe(204);

      expect(s.db.select().from(todo).where(eq(todo.id, 'td-del')).get()).toBeUndefined();
      expect(
        s.db.select().from(message).where(eq(message.conversationId, 'build-del')).all(),
      ).toHaveLength(0);
      expect(
        s.db.select().from(message).where(eq(message.conversationId, 'build-keep')).all(),
      ).toHaveLength(1);
      expect(s.db.select().from(chief).where(eq(chief.id, 'chief-cleanup')).get()?.watches).toEqual(
        [{ todoId: 'td-keep', addedAt: now }],
      );
    } finally {
      s.dispose();
    }
  });
});
