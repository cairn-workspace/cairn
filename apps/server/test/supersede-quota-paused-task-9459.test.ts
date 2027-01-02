import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { oarSessionFollowup, session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleMessageTask } from '../src/runtime/coordinator/oar-coordinator-mcp-task-control.js';
import { supersedePriorFailedTodos } from '../src/runtime/coordinator/oar-coordinator-mcp-todo-link.js';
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

describe('issue #9459 supersede quota-paused tasks and guard message_task', () => {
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

  test('dispatch_task with supersedesTaskId stops and archives a rate_limited prior task', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const pausedTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Quota paused build',
        spec: 'Fix the failing query and verify',
        createdBy: null,
        ownerId: null,
      });
      seedWorkerSession(srv, { id: 'sess-paused-dispatch-1', status: 'rate_limited' });
      srv.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'sess-paused-dispatch-1' })
        .where(eq(todo.id, pausedTodo.id))
        .run();

      const deps = {
        db: srv.db,
        teamId: srv.team.id,
        store: oarStreamStoreOf(srv),
        machineHub: srv.machineHub,
        convHub: srv.convHub,
        hub: srv.hub,
        user: srv.user,
        secretBox: srv.secretBox,
        sessionId: 'chief-test-9459',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);
      const result = await handleDispatchTask(deps, runtime, {
        supersedesTaskId: pausedTodo.id,
        projectId,
      });

      const replacementId = (result as { todoId?: string }).todoId;
      expect(replacementId).toBeTruthy();
      expect(replacementId).not.toBe(pausedTodo.id);

      const pausedAfter = srv.db.select().from(todo).where(eq(todo.id, pausedTodo.id)).get();
      expect(pausedAfter?.archivedAt).not.toBeNull();
      expect(pausedAfter?.supersededBy).toBe(replacementId);

      const priorSessionAfter = srv.db
        .select()
        .from(session)
        .where(eq(session.id, 'sess-paused-dispatch-1'))
        .get();
      expect(priorSessionAfter?.status).not.toBe('rate_limited');
    } finally {
      srv.dispose();
    }
  });

  test('message_task rejects rate_limited sessions and model/account arguments with dispatch_task guidance', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const pausedTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Quota paused task for message_task',
        spec: 'original spec',
        createdBy: null,
        ownerId: null,
      });
      seedWorkerSession(srv, { id: 'sess-paused-msg-1', status: 'rate_limited' });
      srv.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'sess-paused-msg-1' })
        .where(eq(todo.id, pausedTodo.id))
        .run();

      const deps = {
        db: srv.db,
        teamId: srv.team.id,
        store: oarStreamStoreOf(srv),
        machineHub: srv.machineHub,
        convHub: srv.convHub,
        hub: srv.hub,
        user: srv.user,
        secretBox: srv.secretBox,
        sessionId: 'chief-test-9459',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);

      await expect(
        handleMessageTask(deps, runtime, {
          taskId: pausedTodo.id,
          text: 'Switch to another model and continue',
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/dispatch_task[\s\S]*supersedesTaskId/i),
      });

      const queuedFollowups = srv.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.sessionId, 'sess-paused-msg-1'))
        .all();
      expect(queuedFollowups).toHaveLength(0);

      await expect(
        handleMessageTask(deps, runtime, {
          taskId: pausedTodo.id,
          text: 'Switch model',
          model: 'opencode/gemfree/gemini-3.5-flash-lite',
        }),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/dispatch_task[\s\S]*supersedesTaskId/i),
      });
    } finally {
      srv.dispose();
    }
  });
});
