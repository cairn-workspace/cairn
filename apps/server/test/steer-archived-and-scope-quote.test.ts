import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, oarSessionFollowup, session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
  handleSteerTask,
} from '../src/services/coordinator/oar-coordinator-mcp-dispatch.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, postProject } from './helpers.js';

function seedSession(
  srv: Awaited<ReturnType<typeof bootServer>>,
  id: string,
  machineId: string,
  status: 'active' | 'disposed',
) {
  const now = Date.now();
  srv.db
    .insert(session)
    .values({
      id,
      teamId: srv.team.id,
      machineId,
      runtime: 'codex',
      kind: 'worker',
      status,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedChiefOwnerTurn(
  srv: Awaited<ReturnType<typeof bootServer>>,
  threadId: string,
  messageId: string,
  text: string,
) {
  const now = Date.now();
  srv.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: srv.team.id,
      chiefId: 'chief-8033',
      userId: srv.user.id,
      sessionId: 'coord-session-8033-b',
      sessionOpenedAt: now,
      title: 'Chief',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  srv.db
    .insert(chiefMessage)
    .values({
      id: messageId,
      threadId,
      role: 'user',
      content: { text },
      createdAt: now,
    })
    .run();
}

describe('steer_task archived boundary and dispatch_task scopeQuote', () => {
  test('rejects steering archived todo by todoId/sessionId, rejects mismatched pair, allows active sibling', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const machineId = insertMachine(srv, {});

      const archivedTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Archived order export',
        spec: 'Export orders to CSV',
        createdBy: null,
        ownerId: null,
      });
      const activeTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Active billing report',
        spec: 'Generate billing summary',
        createdBy: null,
        ownerId: null,
      });

      seedSession(srv, 'sess-archived-8033', machineId, 'disposed');
      seedSession(srv, 'sess-active-8033', machineId, 'active');

      const archivedAt = Date.now() - 60_000;
      srv.db
        .update(todo)
        .set({ phase: 'done', archivedAt, latestBuildId: 'sess-archived-8033' })
        .where(eq(todo.id, archivedTodo.id))
        .run();
      srv.db
        .update(todo)
        .set({ phase: 'building', archivedAt: null, latestBuildId: 'sess-active-8033' })
        .where(eq(todo.id, activeTodo.id))
        .run();

      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-8033-a',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);

      await expect(
        handleSteerTask(deps, runtime, { todoId: archivedTodo.id, text: 'Also export xlsx' }),
      ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('sourceTodoId') });
      await expect(
        handleSteerTask(deps, runtime, {
          sessionId: 'sess-archived-8033',
          text: 'Also export xlsx by session',
        }),
      ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('sourceTodoId') });

      const archivedRowAfter = srv.db.select().from(todo).where(eq(todo.id, archivedTodo.id)).get();
      expect(archivedRowAfter?.phase).toBe('done');
      expect(archivedRowAfter?.archivedAt).toBe(archivedAt);
      expect(
        srv.db
          .select()
          .from(oarSessionFollowup)
          .where(eq(oarSessionFollowup.sessionId, 'sess-archived-8033'))
          .all(),
      ).toHaveLength(0);

      await expect(
        handleSteerTask(deps, runtime, {
          todoId: activeTodo.id,
          sessionId: 'sess-archived-8033',
          text: 'Mismatch',
        }),
      ).rejects.toMatchObject({ status: 400 });

      const okRes = await handleSteerTask(deps, runtime, {
        todoId: activeTodo.id,
        sessionId: 'sess-active-8033',
        text: 'Add subtotal column',
      });
      expect(['live_steer', 'followup_resume', 'followup_queued']).toContain(okRes.mode);
    } finally {
      srv.dispose();
    }
  });

  test('scopeQuote isolates sibling prompts, validates exact substring and user turn, and differentiates dispatchOncePerTurn', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const threadId = 'thread-8033-scope';
      const ownerMsgId = 'msg-8033-compound';
      seedChiefOwnerTurn(
        srv,
        threadId,
        ownerMsgId,
        '按之前导出任务加个 xlsx；另外做个独立书签页。',
      );
      const priorExport = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Order export CSV',
        spec: 'Export orders to CSV',
        createdBy: null,
        ownerId: null,
      });

      let turnOwnerIds: readonly string[] = [ownerMsgId];
      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        threadId,
        projectId,
        sessionId: 'coord-session-8033-b',
        attachmentsDir: srv.attachmentsDir,
        turnId: () => 'turn-8033-1',
        turnOwnerMessageIds: () => turnOwnerIds,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);

      const resA = await handleDispatchTask(deps, runtime, {
        title: 'Add xlsx export',
        sourceTodoId: priorExport.id,
        scopeQuote: '按之前导出任务加个 xlsx',
        start: false,
      });
      const resB = await handleDispatchTask(deps, runtime, {
        title: 'Build bookmark page',
        scopeQuote: '另外做个独立书签页',
        start: false,
      });

      const idA = 'todoId' in resA && typeof resA.todoId === 'string' ? resA.todoId : '';
      const idB = 'todoId' in resB && typeof resB.todoId === 'string' ? resB.todoId : '';
      const todoA = srv.db.select().from(todo).where(eq(todo.id, idA)).get();
      const todoB = srv.db.select().from(todo).where(eq(todo.id, idB)).get();
      expect(todoA?.spec).toContain('Export orders to CSV');
      expect(todoA?.spec).toContain('按之前导出任务加个 xlsx');
      expect(todoA?.spec).not.toContain('独立书签页');
      expect(todoB?.spec).toContain('另外做个独立书签页');
      expect(todoB?.spec).not.toContain('xlsx');
      expect(todoB?.spec).not.toContain('导出任务');

      await expect(
        handleDispatchTask(deps, runtime, {
          title: 'Hallucinated',
          scopeQuote: '按之前导出任务加个 xlsx 和 pdf',
          start: false,
        }),
      ).rejects.toMatchObject({ status: 400 });

      turnOwnerIds = [];
      await expect(
        handleDispatchTask(deps, runtime, {
          title: 'Wake turn',
          scopeQuote: '另外做个独立书签页',
          start: false,
        }),
      ).rejects.toMatchObject({ status: 400 });

      let dedupCalls = 0;
      const run = () => ({ n: ++dedupCalls });
      expect([
        await runtime.dispatchOncePerTurn(
          { title: 'Same title', scopeQuote: '按之前导出任务加个 xlsx' },
          run,
        ),
        await runtime.dispatchOncePerTurn(
          { title: 'Same title', scopeQuote: '另外做个独立书签页' },
          run,
        ),
      ]).toEqual([{ n: 1 }, { n: 2 }]);
    } finally {
      srv.dispose();
    }
  });
});
