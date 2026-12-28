import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { supersedePriorFailedTodos } from '../src/services/coordinator/oar-coordinator-mcp-todo-link.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

describe('s230 supersedePriorFailedTodos', () => {
  test('populates supersededBy on matching failed todos and removes them from sectioned tasks', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const failedA = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId: projectId,
        title: '修复 s193 执行机重试',
        spec: 'first attempt',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, failedA.id)).run();

      const failedUnrelated = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId: projectId,
        title: '另一个不相关的失败任务',
        spec: 'other',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, failedUnrelated.id)).run();

      const retryB = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId: projectId,
        title: '修复 s193 执行机重试',
        spec: 'retry attempt',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, retryB.id)).run();

      const superseded = supersedePriorFailedTodos(
        { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
        { newTodoId: retryB.id, projectId: projectId, title: retryB.title },
      );

      expect(superseded).toEqual([failedA.id]);

      const rowA = srv.db.select().from(todo).where(eq(todo.id, failedA.id)).get();
      expect(rowA?.supersededBy).toBe(retryB.id);

      const rowOther = srv.db.select().from(todo).where(eq(todo.id, failedUnrelated.id)).get();
      expect(rowOther?.supersededBy).toBeNull();

      const listed = listTasks(srv.svc, srv.team.id, { sectionedOnly: true });
      const ids = listed.entries.filter((e) => e.kind === 'todo').map((e) => e.id);
      expect(ids).not.toContain(failedA.id);
      expect(ids).toContain(retryB.id);
      expect(ids).toContain(failedUnrelated.id);
    } finally {
      srv.dispose();
    }
  });
});
