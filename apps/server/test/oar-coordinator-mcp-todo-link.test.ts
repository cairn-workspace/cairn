import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  linkWorkerTodoAndWatch,
  recordTodoWithoutStarting,
  supersedePriorFailedTodos,
} from '../src/runtime/coordinator/oar-coordinator-mcp-todo-link.js';
import { listTasks } from '../src/runtime/tasks/tasks.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

function seedWorkerSession(
  srv: Awaited<ReturnType<typeof bootServer>>,
  args: { id: string; status: 'rate_limited' | 'stopping' | 'active'; machineId?: string | null },
) {
  const now = Date.now();
  srv.db
    .insert(session)
    .values({
      id: args.id,
      teamId: srv.team.id,
      kind: 'worker',
      runtime: 'acp',
      machineId: args.machineId ?? null,
      status: args.status,
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
}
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

  test('supersedePriorFailedTodos archives explicit rate_limited and stopping prior todos but leaves active running todos intact', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);

      const pausedTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Quota paused task',
        spec: 'initial spec',
        createdBy: null,
        ownerId: null,
      });
      seedWorkerSession(srv, { id: 'sess-rate-limited-1', status: 'rate_limited' });
      srv.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'sess-rate-limited-1' })
        .where(eq(todo.id, pausedTodo.id))
        .run();

      const stoppingTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Stopping quota task',
        spec: 'stopping spec',
        createdBy: null,
        ownerId: null,
      });
      seedWorkerSession(srv, { id: 'sess-stopping-1', status: 'stopping' });
      srv.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'sess-stopping-1' })
        .where(eq(todo.id, stoppingTodo.id))
        .run();

      const activeTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Healthy active task',
        spec: 'active spec',
        createdBy: null,
        ownerId: null,
      });
      seedWorkerSession(srv, { id: 'sess-active-1', status: 'active' });
      srv.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'sess-active-1' })
        .where(eq(todo.id, activeTodo.id))
        .run();

      const replacementA = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Replacement A',
        spec: 'new attempt A',
        createdBy: null,
        ownerId: null,
      });
      const replacementB = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Replacement B',
        spec: 'new attempt B',
        createdBy: null,
        ownerId: null,
      });
      const replacementC = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Replacement C',
        spec: 'new attempt C',
        createdBy: null,
        ownerId: null,
      });

      const supersededPaused = supersedePriorFailedTodos(
        { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
        {
          newTodoId: replacementA.id,
          projectId,
          title: replacementA.title,
          explicitSourceTodoId: pausedTodo.id,
        },
      );
      expect(supersededPaused).toEqual([pausedTodo.id]);
      const pausedRow = srv.db.select().from(todo).where(eq(todo.id, pausedTodo.id)).get();
      expect(pausedRow?.supersededBy).toBe(replacementA.id);
      expect(pausedRow?.archivedAt).not.toBeNull();

      const supersededStopping = supersedePriorFailedTodos(
        { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
        {
          newTodoId: replacementB.id,
          projectId,
          title: replacementB.title,
          explicitSourceTodoId: stoppingTodo.id,
        },
      );
      expect(supersededStopping).toEqual([stoppingTodo.id]);
      const stoppingRow = srv.db.select().from(todo).where(eq(todo.id, stoppingTodo.id)).get();
      expect(stoppingRow?.supersededBy).toBe(replacementB.id);
      expect(stoppingRow?.archivedAt).not.toBeNull();

      const supersededActive = supersedePriorFailedTodos(
        { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
        {
          newTodoId: replacementC.id,
          projectId,
          title: replacementC.title,
          explicitSourceTodoId: activeTodo.id,
        },
      );
      expect(supersededActive).toEqual([]);
      const activeRow = srv.db.select().from(todo).where(eq(todo.id, activeTodo.id)).get();
      expect(activeRow?.supersededBy).toBeNull();
      expect(activeRow?.archivedAt).toBeNull();

      const listed = listTasks(srv.svc, srv.team.id, { sectionedOnly: true });
      const activeIds = listed.entries.filter((e) => e.kind === 'todo').map((e) => e.id);
      expect(activeIds).not.toContain(pausedTodo.id);
      expect(activeIds).not.toContain(stoppingTodo.id);
      expect(activeIds).toContain(activeTodo.id);
    } finally {
      srv.dispose();
    }
  });
});
