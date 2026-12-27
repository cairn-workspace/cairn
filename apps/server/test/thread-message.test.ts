import { threadMessageContentSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, chiefMessage, machine, message, session, todo } from '../src/db/schema.js';
import { messageThreadAsUser } from '../src/services/tasks/thread-message.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

type Phase = (typeof todo.$inferSelect)['phase'];

function seedThread(phase: Phase) {
  H.s.db
    .insert(todo)
    .values({
      id: 'direct-todo',
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Talk to me directly',
      phase,
      phaseAt: 1,
      seqNum: 7,
      latestBuildId: 'direct-build',
    })
    .run();
  H.s.db
    .insert(build)
    .values({
      id: 'direct-build',
      todoId: 'direct-todo',
      withPlan: true,
      triggerSource: 'chief',
      createdAt: 1,
    })
    .run();
}

function send(body: unknown = { content: 'Use the cached index', clientMessageId: 'c-1' }) {
  return req(H.s.app, 'POST', '/api/todos/direct-todo/messages', body);
}

function markers() {
  return H.s.db
    .select()
    .from(chiefMessage)
    .all()
    .filter((row) => String(row.content).includes('thread-message'))
    .map((row) => ({
      row,
      content: threadMessageContentSchema.parse(JSON.parse(String(row.content))),
    }));
}

describe('POST /api/todos/:id/messages', () => {
  test.each([
    ['a queued thread', 'queued'],
    ['an idle todo', 'todo'],
  ] as const)('refuses %s and leaves no marker', async (_label, phase) => {
    seedThread(phase);
    const res = await send();
    expect(res.status).toBe(409);
    expect(markers()).toEqual([]);
    expect(H.s.db.select().from(message).all()).toEqual([]);
  });

  test('refuses a thread that has not started', async () => {
    seedThread('done');
    H.s.db.update(todo).set({ latestBuildId: null }).where(eq(todo.id, 'direct-todo')).run();
    const res = await send();
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/#7 has not started/);
    expect(markers()).toEqual([]);
  });

  test('refuses an archived thread', async () => {
    seedThread('done');
    H.s.db.update(todo).set({ archivedAt: 5 }).where(eq(todo.id, 'direct-todo')).run();
    expect((await send()).status).toBe(409);
    expect(markers()).toEqual([]);
  });

  test('returns 404 for an unknown thread', async () => {
    seedThread('building');
    const res = await req(H.s.app, 'POST', '/api/todos/missing-todo/messages', {
      content: 'hi',
      clientMessageId: 'c-6',
    });
    expect(res.status).toBe(404);
  });

  test.each([
    ['empty content', { content: '   ', clientMessageId: 'c-4' }],
    ['missing client id', { content: 'hi' }],
  ])('rejects %s', async (_label, body) => {
    seedThread('building');
    expect((await send(body)).status).toBe(400);
    expect(markers()).toEqual([]);
  });

  test('a message to another team’s thread is refused at the service', async () => {
    seedThread('building');
    await expect(
      messageThreadAsUser({ ...toolDeps(), convHub: H.s.convHub }, 'other-team', 'direct-todo', {
        content: 'hi',
        clientMessageId: 'c-8',
      }),
    ).rejects.toThrow('todo direct-todo');
    expect(markers()).toEqual([]);
  });

  test('delivers a message to a failed worker-session task without a build row', async () => {
    H.s.db
      .insert(machine)
      .values({
        id: 'failed-oar-machine',
        teamId: H.teamId,
        name: 'Studio',
        online: true,
        lastSeenAt: 1,
      })
      .run();
    H.s.db
      .insert(session)
      .values({
        id: 'failed-oar-session',
        teamId: H.teamId,
        kind: 'worker',
        runtime: 'codex',
        machineId: 'failed-oar-machine',
        projectId: H.projectId,
        status: 'failed',
        epochCursors: {},
        createdAt: 1,
        updatedAt: 2,
      })
      .run();
    H.s.db
      .insert(todo)
      .values({
        id: 'failed-oar-todo',
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'Failed worker task',
        phase: 'failed',
        phaseAt: 2,
        seqNum: 8,
        latestBuildId: 'failed-oar-session',
      })
      .run();

    const first = await req(H.s.app, 'POST', '/api/todos/failed-oar-todo/messages', {
      content: 'Try again with the smaller fixture',
      clientMessageId: 'c-failed-oar-1',
    });
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({
      todoId: 'failed-oar-todo',
      conversationId: 'failed-oar-session',
      delivered: 'new-turn',
    });

    const updated = H.s.db.select().from(todo).where(eq(todo.id, 'failed-oar-todo')).get();
    expect(updated?.phase).toBe('queued');
    expect(markers()).toHaveLength(1);
    expect(markers()[0]?.content).toMatchObject({
      todoId: 'failed-oar-todo',
      conversationId: 'failed-oar-session',
      delivered: 'new-turn',
    });

    const replay = await req(H.s.app, 'POST', '/api/todos/failed-oar-todo/messages', {
      content: 'Try again with the smaller fixture',
      clientMessageId: 'c-failed-oar-1',
    });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual({
      todoId: 'failed-oar-todo',
      conversationId: 'failed-oar-session',
      delivered: 'new-turn',
    });
    expect(markers()).toHaveLength(1);
  });
});
