import { notificationRecordSchema } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, chief, chiefThread, notification, todo } from '../src/db/schema.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { setTodoPhase } from '../src/runtime/tasks/todos.js';
import { bootServer, openStream, postProject, req } from './helpers.js';

async function world() {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const created = (await (
    await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'Thread', spec: '' })
  ).json()) as { id: string };
  const buildId = `build-${created.id}`;
  s.db
    .insert(build)
    .values({
      id: buildId,
      todoId: created.id,
      withPlan: false,
      prevPhase: 'todo',
      triggerSource: 'user',
      createdAt: Date.now(),
    })
    .run();
  s.db
    .update(todo)
    .set({ phase: 'queued', latestBuildId: buildId })
    .where(eq(todo.id, created.id))
    .run();
  return { ...s, projectId, todoId: created.id };
}

type World = Awaited<ReturnType<typeof world>>;

const rowOf = (w: World, entityId = w.todoId) =>
  w.db
    .select()
    .from(notification)
    .where(eq(notification.id, `${w.user.id}:${entityId}`))
    .get();

const listUnread = async (w: World, teamId = w.team.id) =>
  (
    (await (await req(w.app, 'GET', `/api/teams/${teamId}/notifications`)).json()) as {
      unreadThreadIds: string[];
    }
  ).unreadThreadIds;

const post = (w: World, action: 'read' | 'unread', entityId = w.todoId, teamId = w.team.id) =>
  req(w.app, 'POST', `/api/teams/${teamId}/notifications/${entityId}/${action}`);

function insertOwnNotification(
  w: World,
  over: Partial<typeof notification.$inferInsert> = {},
): void {
  w.db
    .insert(notification)
    .values({
      id: `${w.user.id}:${w.todoId}`,
      teamId: w.team.id,
      userId: w.user.id,
      type: 'todo_done',
      entityId: w.todoId,
      entityRef: { title: 'Thread', projectId: null, seqNum: null },
      agentName: 'x',
      agentAvatarUrl: null,
      snippet: null,
      readAt: null,
      createdAt: Date.now(),
      channels: ['in_app'],
      ...over,
    })
    .run();
}

function insertForeignNotification(w: World, over: Partial<typeof notification.$inferInsert>) {
  w.db
    .insert(notification)
    .values({
      id: 'foreign:row',
      teamId: 'other-team',
      userId: w.user.id,
      type: 'todo_done',
      entityId: 'foreign-entity',
      entityRef: { title: 'Elsewhere', projectId: null, seqNum: null },
      agentName: 'x',
      agentAvatarUrl: null,
      snippet: null,
      readAt: null,
      createdAt: Date.now(),
      channels: ['in_app'],
      ...over,
    })
    .run();
}

function follow(w: World, archivedAt: number | null = null) {
  const chiefId = ensureChief({ db: w.db, hub: w.hub, user: w.user }, w.team.id).id;
  const now = Date.now();
  w.db
    .insert(chiefThread)
    .values({
      id: 'chief-follows',
      chiefId,
      userId: w.user.id,
      teamId: w.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
      archivedAt,
    })
    .run();
  w.db
    .update(chief)
    .set({
      watches: [
        {
          todoId: w.todoId,
          projectId: w.projectId,
          seqNum: 1,
          title: 'Thread',
          projectName: '',
          phase: 'building',
          reason: '',
          createdAt: now,
          threadId: 'chief-follows',
          threadTitle: 'Coordinator',
        },
      ],
    })
    .where(eq(chief.id, chiefId))
    .run();
}

describe('a task the Coordinator follows', () => {
  test.each(['waiting_merge', 'needs_input'] as const)(
    'entering %s notifies no one: the Coordinator tells the owner',
    async (phase) => {
      const w = await world();
      follow(w);
      setTodoPhase(w.svc, w.todoId, 'building');
      setTodoPhase(w.svc, w.todoId, phase);
      expect(rowOf(w)).toBeUndefined();
      expect(await listUnread(w)).toEqual([]);
    },
  );

  test.each(['waiting_merge', 'needs_input'] as const)(
    'entering %s notifies when its conversation is archived',
    async (phase) => {
      const w = await world();
      follow(w, Date.now());
      setTodoPhase(w.svc, w.todoId, 'building');
      setTodoPhase(w.svc, w.todoId, phase);
      expect(rowOf(w)).toMatchObject({ readAt: null });
    },
  );
});

describe('phase entry upserts an unread notification', () => {
  test('entering failed notifies no one: the Coordinator owns failures', async () => {
    const w = await world();
    setTodoPhase(w.svc, w.todoId, 'building');
    setTodoPhase(w.svc, w.todoId, 'failed');
    expect(rowOf(w)).toBeUndefined();
  });

  test('entering confirm', async () => {
    const w = await world();
    setTodoPhase(w.svc, w.todoId, 'building');
    setTodoPhase(w.svc, w.todoId, 'needs_input');
    expect(rowOf(w)).toMatchObject({ type: 'plan_ready', readAt: null });
  });

  test('a later phase entry makes a read thread unread again and keeps a single row', async () => {
    const w = await world();
    setTodoPhase(w.svc, w.todoId, 'building');
    setTodoPhase(w.svc, w.todoId, 'needs_input');
    expect((await post(w, 'read')).status).toBe(200);
    expect(await listUnread(w)).toEqual([]);
    setTodoPhase(w.svc, w.todoId, 'building');
    setTodoPhase(w.svc, w.todoId, 'needs_input');
    expect(rowOf(w)).toMatchObject({ type: 'plan_ready', readAt: null });
    expect(await listUnread(w)).toEqual([w.todoId]);
    expect(
      w.db.select().from(notification).where(eq(notification.entityId, w.todoId)).all(),
    ).toHaveLength(1);
  });

  test('phases that need nothing from the user create no row', async () => {
    const w = await world();
    setTodoPhase(w.svc, w.todoId, 'building');
    expect(rowOf(w)).toBeUndefined();
  });
});

describe('GET notifications', () => {
  test('lists only the requested team and signed-in user, unread only', async () => {
    const w = await world();
    insertOwnNotification(w);
    insertForeignNotification(w, {});
    insertForeignNotification(w, {
      id: 'user-other:row',
      teamId: w.team.id,
      userId: 'someone-else',
      entityId: 'other-users-entity',
    });
    insertForeignNotification(w, {
      id: `${w.user.id}:read-one`,
      teamId: w.team.id,
      entityId: 'read-one',
      readAt: Date.now(),
    });
    expect(await listUnread(w)).toEqual([w.todoId]);
  });

  test('unknown team is 404', async () => {
    const w = await world();
    expect((await req(w.app, 'GET', '/api/teams/nope/notifications')).status).toBe(404);
  });
});

describe('POST read / unread', () => {
  test('read flips readAt, drops the id from the list and returns the record', async () => {
    const w = await world();
    insertOwnNotification(w);
    const res = await post(w, 'read');
    expect(res.status).toBe(200);
    const body = notificationRecordSchema.parse(await res.json());
    expect(body.readAt).not.toBeNull();
    expect(rowOf(w)?.readAt).toBe(body.readAt);
    expect(await listUnread(w)).toEqual([]);
  });

  test('read is idempotent and keeps the first readAt', async () => {
    const w = await world();
    insertOwnNotification(w);
    expect(rowOf(w)?.readAt).toBeNull();
    await post(w, 'read');
    const readAt = rowOf(w)?.readAt;
    expect(readAt).not.toBeNull();
    await post(w, 'read');
    expect(rowOf(w)?.readAt).toBe(readAt);
  });

  test('unread clears readAt on an existing row', async () => {
    const w = await world();
    insertOwnNotification(w);
    await post(w, 'read');
    const res = await post(w, 'unread');
    expect(res.status).toBe(200);
    expect(notificationRecordSchema.parse(await res.json()).readAt).toBeNull();
    expect(rowOf(w)).toMatchObject({ type: 'todo_done', readAt: null });
    expect(await listUnread(w)).toEqual([w.todoId]);
  });

  test('unread on a todo that never had a row creates one', async () => {
    const w = await world();
    expect(rowOf(w)).toBeUndefined();
    const res = await post(w, 'unread');
    expect(res.status).toBe(200);
    expect(rowOf(w)).toMatchObject({ type: 'marked_unread', readAt: null, teamId: w.team.id });
    expect(await listUnread(w)).toEqual([w.todoId]);
  });

  test('unread twice leaves one unread row', async () => {
    const w = await world();
    await post(w, 'unread');
    await post(w, 'unread');
    expect(
      w.db.select().from(notification).where(eq(notification.entityId, w.todoId)).all(),
    ).toHaveLength(1);
  });

  test('read with no row is 404', async () => {
    const w = await world();
    expect((await post(w, 'read')).status).toBe(404);
  });

  test('unknown entity is 404 for both routes', async () => {
    const w = await world();
    expect((await post(w, 'read', 'nope')).status).toBe(404);
    expect((await post(w, 'unread', 'nope')).status).toBe(404);
  });

  test('unknown team is 404 for both routes', async () => {
    const w = await world();
    insertOwnNotification(w);
    expect((await post(w, 'read', w.todoId, 'nope')).status).toBe(404);
    expect((await post(w, 'unread', w.todoId, 'nope')).status).toBe(404);
    expect(rowOf(w)?.readAt).toBeNull();
  });

  test('a row owned by another team cannot be flipped through this team', async () => {
    const w = await world();
    insertForeignNotification(w, { id: `${w.user.id}:foreign-entity` });
    expect((await post(w, 'read', 'foreign-entity')).status).toBe(404);
    expect((await post(w, 'unread', 'foreign-entity')).status).toBe(404);
    expect(
      w.db
        .select()
        .from(notification)
        .where(
          and(eq(notification.entityId, 'foreign-entity'), eq(notification.teamId, 'other-team')),
        )
        .get()?.readAt,
    ).toBeNull();
  });

  test('read publishes the updated record to the team stream', async () => {
    const w = await world();
    insertOwnNotification(w);
    const stream = await openStream(w.app, w.team.id);
    try {
      await post(w, 'read');
      const frame = (await stream.next(
        (ev) =>
          ev.type === 'notification' &&
          (ev.notification as { readAt: number | null }).readAt !== null,
        3000,
      )) as { notification: { entityId: string } };
      expect(frame.notification.entityId).toBe(w.todoId);
    } finally {
      stream.close();
    }
  });
});
