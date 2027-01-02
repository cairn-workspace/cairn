import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { oarSessionFollowup, session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  createCoordinatorDispatchRuntime,
  handleMessageTask,
  handleShipTask,
  handleStopTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-task-control.js';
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
describe('oar-coordinator-mcp-task-control', () => {
  test('dispatchOncePerTurn deduplicates identical calls within one turn and resets on new turn', async () => {
    const srv = await bootServer();
    try {
      let currentTurn = 'turn-1';
      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-control-1',
        attachmentsDir: srv.attachmentsDir,
        turnId: () => currentTurn,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);
      let calls = 0;
      const run = () => {
        calls += 1;
        return { call: calls };
      };
      const first = await runtime.dispatchOncePerTurn({ prompt: 'check status' }, run);
      const second = await runtime.dispatchOncePerTurn({ prompt: 'check status' }, run);
      expect(first).toEqual({ call: 1 });
      expect(second).toEqual({ call: 1 });
      expect(calls).toBe(1);

      const signIn = await runtime.dispatchOncePerTurn({ title: '修复登录', projectId: 'p' }, run);
      const changelog = await runtime.dispatchOncePerTurn(
        { title: '写更新日志', projectId: 'p' },
        run,
      );
      expect([signIn, changelog]).toEqual([{ call: 2 }, { call: 3 }]);
      calls = 1;

      currentTurn = 'turn-2';
      const third = await runtime.dispatchOncePerTurn({ prompt: 'check status' }, run);
      expect(third).toEqual({ call: 2 });
      expect(calls).toBe(2);
    } finally {
      srv.dispose();
    }
  });

  test('reopenSteeredTodo moves terminal linked todo back to building and handlers validate required args', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const t = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Steerable todo',
        spec: 'spec',
        createdBy: null,
        ownerId: null,
      });
      srv.db
        .update(todo)
        .set({ phase: 'stopped', latestBuildId: 'worker-sess-steer-1' })
        .where(eq(todo.id, t.id))
        .run();

      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-control-2',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);
      runtime.reopenSteeredTodo('worker-sess-steer-1');
      const reopened = srv.db.select().from(todo).where(eq(todo.id, t.id)).get();
      expect(reopened?.phase).toBe('building');

      await expect(handleMessageTask(deps, runtime, {})).rejects.toThrow(
        'message_task requires sessionId or taskId',
      );
      await expect(handleShipTask(deps, runtime, {})).rejects.toThrow(
        'ship_task requires sessionId',
      );
      await expect(
        handleStopTask(deps, runtime, { sessionId: 'missing-session-id' }),
      ).rejects.toThrow('OAR session missing-session-id');

      const now = Date.now();
      srv.db
        .insert(session)
        .values({
          id: 'worker-sess-done-1',
          teamId: srv.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'disposed',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now - 5_000,
          updatedAt: now - 1_000,
        })
        .run();
      const finishedTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Finished todo',
        spec: 'done work',
        createdBy: null,
        ownerId: null,
      });
      srv.db
        .update(todo)
        .set({ phase: 'done', latestBuildId: 'worker-sess-done-1' })
        .where(eq(todo.id, finishedTodo.id))
        .run();

      const stoppedFinished = await handleStopTask(deps, runtime, {
        sessionId: 'worker-sess-done-1',
      });
      expect(stoppedFinished).toMatchObject({
        ok: true,
        alreadyFinished: true,
        status: 'disposed',
      });
      expect(stoppedFinished.summary).toContain('already completed/finished');
    } finally {
      srv.dispose();
    }
  });

  test('reopenSteeredTodo clears mergeRequestMessageId only when reopening from needs_input', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const needsInputTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Needs input todo',
        spec: 'clarify',
        createdBy: null,
        ownerId: null,
      });
      const waitingMergeTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Waiting merge todo',
        spec: 'review',
        createdBy: null,
        ownerId: null,
      });
      srv.db
        .update(todo)
        .set({
          phase: 'needs_input',
          latestBuildId: 'worker-sess-mr-needs-input',
          mergeRequestMessageId: 'msg-mr-needs-input',
        })
        .where(eq(todo.id, needsInputTodo.id))
        .run();
      srv.db
        .update(todo)
        .set({
          phase: 'waiting_merge',
          latestBuildId: 'worker-sess-mr-waiting-merge',
          mergeRequestMessageId: 'msg-mr-waiting-merge',
        })
        .where(eq(todo.id, waitingMergeTodo.id))
        .run();

      const deps = {
        db: srv.db,
        svc: srv.svc,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-control-mr',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);
      runtime.reopenSteeredTodo('worker-sess-mr-needs-input');
      runtime.reopenSteeredTodo('worker-sess-mr-waiting-merge');

      const afterNeedsInput = srv.db
        .select()
        .from(todo)
        .where(eq(todo.id, needsInputTodo.id))
        .get();
      const afterWaitingMerge = srv.db
        .select()
        .from(todo)
        .where(eq(todo.id, waitingMergeTodo.id))
        .get();

      expect(afterNeedsInput?.phase).toBe('building');
      expect(afterNeedsInput?.mergeRequestMessageId).toBeNull();
      expect(afterWaitingMerge?.phase).toBe('building');
      expect(afterWaitingMerge?.mergeRequestMessageId).toBe('msg-mr-waiting-merge');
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
