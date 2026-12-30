import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { oarSessionFollowup, project, session, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer, insertMachine, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function world() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner' });
  const events: Array<{ type?: unknown; sessionId?: unknown }> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; sessionId?: unknown });
    }),
  );
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-delete-archive',
    threadId: 'chief-delete-archive',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
  if (dispatchTool === undefined) throw new Error('dispatch_task missing');
  const dispatch = async (args: Record<string, unknown>) =>
    (await dispatchTool.invoke(args)) as { todoId: string; workerSessionId: string };
  const queueFollowup = (sessionId: string) =>
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: `followup-${sessionId}`,
        sessionId,
        teamId: s.team.id,
        machineId,
        clientMessageId: 'owner-message-1',
        text: 'one more thing',
        state: 'queued_offline',
        targetEpoch: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as never)
      .run();
  const followupsOf = (sessionId: string) =>
    s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.sessionId, sessionId)).all();
  return { s, events, dispatch, queueFollowup, followupsOf };
}

describe('deleting or archiving a task leaves no work behind', () => {
  test('deleting a task that is running stops its session on the runner', async () => {
    const w = world();
    const task = await w.dispatch({ prompt: 'long job' });
    w.s.db
      .update(session)
      .set({ status: 'active' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    w.events.length = 0;

    const res = await req(w.s.app, 'DELETE', `/api/todos/${task.todoId}`);

    expect(res.status).toBe(204);
    expect(w.s.db.select().from(todo).where(eq(todo.id, task.todoId)).get()).toBeUndefined();
    expect(
      w.events.some((e) => e.type === 'oar.worker.abort' && e.sessionId === task.workerSessionId),
    ).toBe(true);
    const status = w.s.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, task.workerSessionId))
      .get()?.status;
    expect(status).toBe('stopping');
  });

  test('deleting a finished task drops the follow-up the owner left waiting for it', async () => {
    const w = world();
    const task = await w.dispatch({ prompt: 'job' });
    w.s.db
      .update(session)
      .set({ status: 'completed' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    w.queueFollowup(task.workerSessionId);

    const res = await req(w.s.app, 'DELETE', `/api/todos/${task.todoId}`);

    expect(res.status).toBe(204);
    expect(w.followupsOf(task.workerSessionId)).toHaveLength(0);
  });

  test('archiving a finished task drops the follow-up the owner left waiting for it', async () => {
    const w = world();
    const task = await w.dispatch({ prompt: 'job' });
    w.s.db
      .update(session)
      .set({ status: 'completed' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    w.queueFollowup(task.workerSessionId);

    const res = await req(w.s.app, 'POST', `/api/todos/${task.todoId}/archive`);

    expect(res.status).toBe(200);
    expect(w.followupsOf(task.workerSessionId)).toHaveLength(0);
  });

  test('deleting a task whose worker is active on an offline runner settles the session and unblocks project deletion', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'offline-runner' });
    const now = Date.now();
    s.db
      .insert(project)
      .values({ id: 'proj-del-off', teamId: s.team.id, name: 'Offline Del' })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-del-off',
        teamId: s.team.id,
        projectId: 'proj-del-off',
        title: 'Offline task',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: 'ses-del-off',
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: 'ses-del-off',
        teamId: s.team.id,
        projectId: 'proj-del-off',
        machineId,
        kind: 'worker',
        runtime: 'pi',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const delTodoRes = await req(s.app, 'DELETE', '/api/todos/todo-del-off');
    expect(delTodoRes.status).toBe(204);

    const settled = s.db.select().from(session).where(eq(session.id, 'ses-del-off')).get();
    expect(settled?.status).toBe('interrupted');
    expect(settled?.closedAt).not.toBeNull();

    const delProjRes = await req(s.app, 'DELETE', '/api/projects/proj-del-off');
    expect(delProjRes.status).toBe(204);
  });

  test('archiving a task whose worker is active, stopping, or parked_offline on an offline runner settles the session and unblocks project deletion', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'offline-runner' });
    const now = Date.now();
    s.db
      .insert(project)
      .values({ id: 'proj-arch-off', teamId: s.team.id, name: 'Offline Arch' })
      .run();
    const statuses = ['active', 'stopping', 'parked_offline'] as const;
    for (let i = 0; i < statuses.length; i += 1) {
      const status = statuses[i];
      const todoId = `todo-arch-off-${i}`;
      const sessionId = `ses-arch-off-${i}`;
      s.db
        .insert(todo)
        .values({
          id: todoId,
          teamId: s.team.id,
          projectId: 'proj-arch-off',
          title: `Offline task ${status}`,
          phase: 'building',
          phaseAt: now,
          seqNum: i + 1,
          latestBuildId: sessionId,
        })
        .run();
      s.db
        .insert(session)
        .values({
          id: sessionId,
          teamId: s.team.id,
          projectId: 'proj-arch-off',
          machineId,
          kind: 'worker',
          runtime: 'pi',
          status,
          runEpoch: 1,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        })
        .run();
      const archRes = await req(s.app, 'POST', `/api/todos/${todoId}/archive`);
      expect(archRes.status).toBe(200);
      const settled = s.db.select().from(session).where(eq(session.id, sessionId)).get();
      expect(settled?.status).toBe('interrupted');
      expect(settled?.closedAt).not.toBeNull();
    }

    const delProjRes = await req(s.app, 'DELETE', '/api/projects/proj-arch-off');
    expect(delProjRes.status).toBe(204);
  });
});
