import { chiefIdFormat, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  dueEvent as dueEventTable,
  notification as notificationTable,
} from '../src/db/schema.js';
import { notificationAwayEventId } from '../src/integrations/notifications/notification-router.js';
import {
  listUnreadEntityIds,
  notifyChiefMessage,
} from '../src/integrations/notifications/notifications.js';
import { newRecordId } from '../src/lib/ids.js';
import { canDeliverNotification } from '../src/services/projects/project-visibility.js';
import { bootServer, postProject, req } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('deleteTodo and deleteProject notification cleanup (#5704)', () => {
  test('DELETE /api/todos/:id and DELETE /api/projects/:id remove notifications, cancel away due events, and clear unreadThreadIds', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const projectId = await postProject(s.app);
    const t1 = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'Task 1', spec: '' })
      ).json(),
    );
    const t2 = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'Task 2', spec: '' })
      ).json(),
    );

    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const channelThreadId = `chief-${newRecordId()}`;
    const now = Date.now();
    s.db
      .insert(chiefTable)
      .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: now })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: channelThreadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: 'Project channel',
        sessionId: newRecordId(),
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(
      (await req(s.app, 'POST', `/api/teams/${s.team.id}/notifications/${t1.id}/unread`)).status,
    ).toBe(200);
    expect(
      (await req(s.app, 'POST', `/api/teams/${s.team.id}/notifications/${t2.id}/unread`)).status,
    ).toBe(200);
    const channelNotice = notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: channelThreadId,
        message: 'Channel update',
        agent: { name: 'Cairn', avatarUrl: null },
      },
    );

    const n1Id = `${s.user.id}:${t1.id}`;
    const n2Id = `${s.user.id}:${t2.id}`;
    s.db
      .insert(dueEventTable)
      .values([
        { id: notificationAwayEventId(n1Id), kind: 'notification-away', dueAt: now + 60_000 },
        { id: notificationAwayEventId(n2Id), kind: 'notification-away', dueAt: now + 60_000 },
        {
          id: notificationAwayEventId(channelNotice.id),
          kind: 'notification-away',
          dueAt: now + 60_000,
        },
      ])
      .run();

    const beforeRes = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/notifications`)
    ).json()) as { unreadThreadIds: string[] };
    expect(beforeRes.unreadThreadIds).toEqual(
      expect.arrayContaining([t1.id, t2.id, channelThreadId]),
    );

    expect((await req(s.app, 'DELETE', `/api/todos/${t1.id}`)).status).toBe(204);
    expect(
      s.db.select().from(notificationTable).where(eq(notificationTable.id, n1Id)).get(),
    ).toBeUndefined();
    expect(
      s.db
        .select()
        .from(dueEventTable)
        .where(eq(dueEventTable.id, notificationAwayEventId(n1Id)))
        .get(),
    ).toBeUndefined();
    const afterT1 = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/notifications`)
    ).json()) as { unreadThreadIds: string[] };
    expect(afterT1.unreadThreadIds).not.toContain(t1.id);
    expect(afterT1.unreadThreadIds).toEqual(expect.arrayContaining([t2.id, channelThreadId]));

    expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(204);
    expect(
      s.db.select().from(notificationTable).where(eq(notificationTable.teamId, s.team.id)).all(),
    ).toEqual([]);
    expect(
      s.db
        .select()
        .from(dueEventTable)
        .where(eq(dueEventTable.id, notificationAwayEventId(n2Id)))
        .get(),
    ).toBeUndefined();
    expect(
      s.db
        .select()
        .from(dueEventTable)
        .where(eq(dueEventTable.id, notificationAwayEventId(channelNotice.id)))
        .get(),
    ).toBeUndefined();
    const afterProject = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/notifications`)
    ).json()) as { unreadThreadIds: string[] };
    expect(afterProject.unreadThreadIds).toEqual([]);
  });

  test('activeNotificationProject and canDeliverNotification reject orphaned notifications for deleted entities', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const orphanId = `${s.user.id}:${newRecordId()}`;
    const missingProjectId = newRecordId();
    s.db
      .insert(notificationTable)
      .values({
        id: orphanId,
        teamId: s.team.id,
        userId: s.user.id,
        type: 'todo_done',
        entityId: newRecordId(),
        entityRef: { title: 'Deleted task', projectId: missingProjectId, seqNum: 1 },
        agentName: 'Cairn',
        createdAt: Date.now(),
      })
      .run();

    expect(canDeliverNotification(s.db, orphanId)).toBe(false);
    expect(listUnreadEntityIds({ db: s.db, hub: s.hub, user: s.user }, s.team.id)).toEqual([]);
  });
});
