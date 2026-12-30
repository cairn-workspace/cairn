import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { oarSessionFollowup, project, session, todo } from '../src/db/schema.js';
import { bootServer, insertMachine, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedWorker(
  s: ReturnType<typeof bootServer>,
  opts: {
    projectId: string;
    todoId: string;
    sessionId: string;
    machineId: string | null;
    status: (typeof session.$inferInsert)['status'];
    phase: 'building' | 'todo' | 'done';
    seqNum: number;
  },
) {
  const now = Date.now();
  const existingProject = s.db.select().from(project).where(eq(project.id, opts.projectId)).get();
  if (existingProject === undefined) {
    s.db
      .insert(project)
      .values({ id: opts.projectId, teamId: s.team.id, name: `Project ${opts.projectId}` })
      .run();
  }
  s.db
    .insert(todo)
    .values({
      id: opts.todoId,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: `Task ${opts.todoId}`,
      phase: opts.phase,
      phaseAt: now,
      seqNum: opts.seqNum,
      latestBuildId: opts.sessionId,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: opts.sessionId,
      teamId: s.team.id,
      projectId: opts.projectId,
      machineId: opts.machineId,
      kind: 'worker',
      runtime: 'pi',
      status: opts.status,
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

describe('archiving a project stops its live worker sessions', () => {
  test('POST /api/projects/:id/archive settles offline worker sessions and unblocks delete without touching other projects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'offline-runner' });
    seedWorker(s, {
      projectId: 'proj-arch-1',
      todoId: 'todo-arch-1',
      sessionId: 'ses-arch-active',
      machineId,
      status: 'active',
      phase: 'building',
      seqNum: 1,
    });
    seedWorker(s, {
      projectId: 'proj-other-1',
      todoId: 'todo-other-1',
      sessionId: 'ses-other-active',
      machineId,
      status: 'active',
      phase: 'building',
      seqNum: 2,
    });

    const archRes = await req(s.app, 'POST', '/api/projects/proj-arch-1/archive');
    expect(archRes.status).toBe(200);

    const archivedSession = s.db
      .select()
      .from(session)
      .where(eq(session.id, 'ses-arch-active'))
      .get();
    expect(archivedSession?.status).toBe('interrupted');
    expect(archivedSession?.closedAt).not.toBeNull();

    const archivedTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-arch-1')).get();
    expect(archivedTodo?.phase).toBe('stopped');

    const otherSession = s.db
      .select()
      .from(session)
      .where(eq(session.id, 'ses-other-active'))
      .get();
    expect(otherSession?.status).toBe('active');
    const otherTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-other-1')).get();
    expect(otherTodo?.phase).toBe('building');

    const delRes = await req(s.app, 'DELETE', '/api/projects/proj-arch-1');
    expect(delRes.status).toBe(204);
  });

  test('POST /api/projects/:id/archive sends abort to connected active workers and disposes warm_idle workers', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'live-runner' });
    const events: Array<{ type?: unknown; sessionId?: unknown }> = [];
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; sessionId?: unknown });
    });
    disposables.push(unsubscribe);

    seedWorker(s, {
      projectId: 'proj-online',
      todoId: 'todo-online-active',
      sessionId: 'ses-online-active',
      machineId,
      status: 'active',
      phase: 'building',
      seqNum: 1,
    });
    seedWorker(s, {
      projectId: 'proj-online',
      todoId: 'todo-online-idle',
      sessionId: 'ses-online-idle',
      machineId,
      status: 'warm_idle',
      phase: 'done',
      seqNum: 2,
    });

    const archRes = await req(s.app, 'POST', '/api/projects/proj-online/archive');
    expect(archRes.status).toBe(200);

    expect(
      events.some((e) => e.type === 'oar.worker.abort' && e.sessionId === 'ses-online-active'),
    ).toBe(true);
    expect(
      events.some((e) => e.type === 'oar.worker.dispose' && e.sessionId === 'ses-online-idle'),
    ).toBe(true);

    const activeRow = s.db.select().from(session).where(eq(session.id, 'ses-online-active')).get();
    expect(activeRow?.status).toBe('stopping');
    const idleRow = s.db.select().from(session).where(eq(session.id, 'ses-online-idle')).get();
    expect(idleRow?.status).toBe('disposed');

    const activeTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-online-active')).get();
    expect(activeTodo?.phase).toBe('stopped');
    const doneTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-online-idle')).get();
    expect(doneTodo?.phase).toBe('done');
  });

  test('POST /api/projects/:id/archive stops live task apps and cancels pending followups even for completed sessions', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'app-runner' });
    const events: Array<{ type?: unknown; todoId?: unknown }> = [];
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; todoId?: unknown });
    });
    disposables.push(unsubscribe);

    seedWorker(s, {
      projectId: 'proj-app-arch',
      todoId: 'todo-app-arch',
      sessionId: 'ses-app-completed',
      machineId,
      status: 'completed',
      phase: 'done',
      seqNum: 1,
    });
    const now = Date.now();
    s.db
      .update(todo)
      .set({
        app: {
          name: 'Preview',
          command: 'pnpm dev',
          cwd: '/tmp/app',
          status: 'running',
          machineId,
          sessionId: 'ses-app-completed',
          offeredAt: now,
          startedAt: now,
          port: 41_100,
        },
      })
      .where(eq(todo.id, 'todo-app-arch'))
      .run();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'fu-proj-arch-1',
        sessionId: 'ses-app-completed',
        teamId: s.team.id,
        machineId,
        clientMessageId: 'cm-proj-arch-1',
        text: 'follow up after archive',
        state: 'queued_offline',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const archRes = await req(s.app, 'POST', '/api/projects/proj-app-arch/archive');
    expect(archRes.status).toBe(200);

    expect(events.some((e) => e.type === 'machine.app.stop' && e.todoId === 'todo-app-arch')).toBe(
      true,
    );
    const updatedTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-app-arch')).get();
    expect(updatedTodo?.app?.status).toBe('stopped');
    const followup = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.id, 'fu-proj-arch-1'))
      .get();
    expect(followup).toBeUndefined();
  });

  test('DELETE /api/projects/:id stops live task apps on deleted project todos', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'delete-app-runner' });
    const events: Array<{ type?: unknown; todoId?: unknown }> = [];
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; todoId?: unknown });
    });
    disposables.push(unsubscribe);

    seedWorker(s, {
      projectId: 'proj-app-del',
      todoId: 'todo-app-del',
      sessionId: 'ses-app-del',
      machineId,
      status: 'completed',
      phase: 'done',
      seqNum: 1,
    });
    const now = Date.now();
    s.db
      .update(todo)
      .set({
        app: {
          name: 'Preview',
          command: 'pnpm dev',
          cwd: '/tmp/app',
          status: 'running',
          machineId,
          sessionId: 'ses-app-del',
          offeredAt: now,
          startedAt: now,
          port: 41_200,
        },
      })
      .where(eq(todo.id, 'todo-app-del'))
      .run();

    const delRes = await req(s.app, 'DELETE', '/api/projects/proj-app-del');
    expect(delRes.status).toBe(204);
    expect(events.some((e) => e.type === 'machine.app.stop' && e.todoId === 'todo-app-del')).toBe(
      true,
    );
  });
});
