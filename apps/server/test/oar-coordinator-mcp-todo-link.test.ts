import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  linkWorkerTodoAndWatch,
  recordTodoWithoutStarting,
  supersedePriorFailedTodos,
} from '../src/services/coordinator/oar-coordinator-mcp-todo-link.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

describe('oar-coordinator-mcp-todo-link', () => {
  test('recordTodoWithoutStarting saves a todo under Up next without starting a worker', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-record-only',
        attachmentsDir: srv.attachmentsDir,
      };
      const res = recordTodoWithoutStarting(deps, {
        prompt: 'Draft release checklist for next build',
        title: 'Release checklist',
        projectId,
      });
      expect(res.ok).toBe(true);
      expect(res.started).toBe(false);
      expect(res.projectId).toBe(projectId);
      const row = srv.db.select().from(todo).where(eq(todo.id, res.todoId)).get();
      expect(row?.title).toBe('Release checklist');
      expect(row?.latestBuildId).toBeNull();
    } finally {
      srv.dispose();
    }
  });

  test('linkWorkerTodoAndWatch links workerSessionId and supersedes matching failed todos', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const failed = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Run nightly audit',
        spec: 'first run',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, failed.id)).run();

      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-link-watch',
        attachmentsDir: srv.attachmentsDir,
      };
      const linked = linkWorkerTodoAndWatch(deps, {
        workerSessionId: 'worker-sess-link-1',
        prompt: 'Re-run nightly audit cleanly',
        title: 'Run nightly audit',
        projectId,
      });
      expect(linked).not.toBeNull();
      expect(linked?.latestBuildId).toBe('worker-sess-link-1');
      expect(linked?.phase).toBe('building');
      const prior = srv.db.select().from(todo).where(eq(todo.id, failed.id)).get();
      expect(prior?.supersededBy).toBe(linked?.id);
      expect(
        supersedePriorFailedTodos(
          { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
          { newTodoId: linked!.id, projectId, title: 'Run nightly audit' },
        ),
      ).toEqual([]);
    } finally {
      srv.dispose();
    }
  });
});
