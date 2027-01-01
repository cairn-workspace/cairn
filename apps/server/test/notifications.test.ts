import { notificationEventSchema, notificationRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  chiefThread,
  notification,
  todo as todoTable,
} from '../src/db/schema.js';
import { notificationDisplayText } from '../src/integrations/notifications/notification-router.js';
import { notifyChiefMessage, notifyTodo } from '../src/integrations/notifications/notifications.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import {
  oarLifecycleTargetOf,
  routeOarLifecycleOutcome,
} from '../src/runtime/oar/oar-control-plane-hooks.js';
import { bootServer, openStream, postProject, req, type TestServer } from './helpers.js';

async function withOarTodo(): Promise<
  TestServer & { todoId: string; sessionId: string; projectId: string }
> {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const todoDoc = (await (
    await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: '写周报', spec: '' })
  ).json()) as { id: string; projectId: string; title: string; seqNum: number };
  // An OAR worker session is recorded as a build row linked to the todo.
  const sessionId = newUuidv7();
  s.db
    .insert(buildTable)
    .values({
      id: sessionId,
      todoId: todoDoc.id,
      withPlan: false,
      triggerSource: 'user',
      createdAt: nowMs(),
    })
    .run();
  s.db
    .update(todoTable)
    .set({ latestBuildId: sessionId })
    .where(eq(todoTable.id, todoDoc.id))
    .run();
  return { ...s, todoId: todoDoc.id, sessionId, projectId };
}

function lifecycleOutcome(
  s: TestServer,
  sessionId: string,
  outcome: Parameters<typeof routeOarLifecycleOutcome>[2],
) {
  const deps = { db: s.db, hub: s.hub, user: s.user, vapidKeys: s.vapidKeys };
  const target = oarLifecycleTargetOf(s.db, { sessionId, teamId: s.team.id, kind: 'worker' });
  const routed = routeOarLifecycleOutcome(deps, target, outcome);
  expect(routed.notification).toBeNull();
  notifyTodo(deps, target, routed.notificationType);
  return routed;
}

function notificationFrames(stream: Awaited<ReturnType<typeof openStream>>) {
  return (timeoutMs = 300) =>
    stream.next((ev) => ev.type === 'notification', timeoutMs) as Promise<{
      type: 'notification';
      notification: Record<string, unknown>;
    }>;
}

describe('OAR lifecycle notification matrix (r5 section 7.2 field by field)', () => {
  test('waiting_approval -> plan_ready: event shape field by field + channels always in_app', async () => {
    const s = await withOarTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      const result = lifecycleOutcome(s, s.sessionId, 'waiting_approval');
      expect(result.notificationType).toBe('plan_ready');

      const frame = await notificationFrames(stream)(3000);
      const ev = notificationEventSchema.parse(frame);
      const n = ev.notification;
      expect(n).toMatchObject({
        id: `${s.user.id}:${s.todoId}`,
        teamId: s.team.id,
        userId: s.user.id,
        type: 'plan_ready',
        entityId: s.todoId,
        entityRef: { title: '写周报', projectId: s.projectId, seqNum: 1 },
        agent: { name: s.user.displayName, avatarUrl: s.user.avatarUrl },
        snippet: null,
        readAt: null,
        channels: ['in_app'],
      });
      expect(Number.isInteger(n.createdAt)).toBe(true);
      expect(notificationRecordSchema.safeParse(n).success).toBe(true);
    } finally {
      stream.close();
      s.dispose();
    }
  });

  test('completion twice = same-key upsert (single row, readAt reset)', async () => {
    const s = await withOarTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      lifecycleOutcome(s, s.sessionId, 'completed');
      await notificationFrames(stream)(3000);
      const readRes = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/notifications/${s.todoId}/read`,
        {},
      );
      expect(readRes.status).toBe(200);
      lifecycleOutcome(s, s.sessionId, 'completed');

      const frame = await notificationFrames(stream)(3000);
      const ev = notificationEventSchema.parse(frame);
      expect(ev.notification.type).toBe('todo_done');
      expect(ev.notification.id).toBe(`${s.user.id}:${s.todoId}`);
      expect(ev.notification.entityRef).toEqual({
        title: '写周报',
        projectId: s.projectId,
        seqNum: 1,
      });
      expect(ev.notification.channels).toEqual(['in_app']);

      const rows = s.db
        .select()
        .from(notification)
        .where(eq(notification.entityId, s.todoId))
        .all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.type).toBe('todo_done');
      expect(rows[0]?.readAt).toBeNull();
    } finally {
      stream.close();
      s.dispose();
    }
  });

  test('a scheduled session completing emits todo_done without requiring a merge', async () => {
    const s = await withOarTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      const result = lifecycleOutcome(s, s.sessionId, 'completed');
      expect(result.notificationType).toBe('todo_done');
      const frame = await notificationFrames(stream)(3000);
      expect(notificationEventSchema.parse(frame).notification.type).toBe('todo_done');
    } finally {
      stream.close();
      s.dispose();
    }
  });

  test('failed lifecycle outcome reports todo_failed instead of a done event', async () => {
    const s = await withOarTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      const done = lifecycleOutcome(s, s.sessionId, 'completed');
      expect(done.notificationType).toBe('todo_done');
      const doneFrame = notificationEventSchema.parse(await notificationFrames(stream)(3000));
      expect(doneFrame.notification).toMatchObject({ type: 'todo_done', readAt: null });

      const failed = lifecycleOutcome(s, s.sessionId, 'failed');
      expect(failed.notificationType).toBe('todo_failed');
    } finally {
      stream.close();
      s.dispose();
    }
  });

  test('chief_message: snippet=full message text, entityRef=thread title (projectId/seqNum null)', async () => {
    const s = bootServer();
    const stream = await openStream(s.app, s.team.id);
    try {
      const threadId = `chief-${newUuidv7()}`;
      const now = nowMs();
      s.db
        .insert(chiefThread)
        .values({
          id: threadId,
          chiefId: `chief-${s.user.id}-${s.team.id}`,
          userId: s.user.id,
          teamId: s.team.id,
          title: '部署检查',
          createdAt: now,
          updatedAt: now,
          sessionId: newUuidv7(),
          sessionOpenedAt: now,
        })
        .run();

      const record = notifyChiefMessage(
        { db: s.db, hub: s.hub, user: s.user },
        {
          threadId,
          message: '已把 #2 派给小林，预计今天完成。',
          agent: { name: '总管', avatarUrl: null },
        },
      );
      expect(notificationRecordSchema.safeParse(record).success).toBe(true);

      const frame = await notificationFrames(stream)(3000);
      const ev = notificationEventSchema.parse(frame);
      expect(ev.notification).toMatchObject({
        type: 'chief_message',
        entityId: threadId,
        id: `${s.user.id}:${threadId}`,
        entityRef: { title: '部署检查', projectId: null, seqNum: null },
        agent: { name: '总管', avatarUrl: null },
        snippet: '已把 #2 派给小林，预计今天完成。',
        channels: ['in_app'],
      });
    } finally {
      stream.close();
      s.dispose();
    }
  });

  test('a chief message carrying an attachment token reads as text in its shown body', async () => {
    const s = bootServer();
    try {
      const threadId = `chief-${newUuidv7()}`;
      const now = nowMs();
      s.db
        .insert(chiefThread)
        .values({
          id: threadId,
          chiefId: `chief-${s.user.id}-${s.team.id}`,
          userId: s.user.id,
          teamId: s.team.id,
          title: '模型选择器',
          createdAt: now,
          updatedAt: now,
          sessionId: newUuidv7(),
          sessionOpenedAt: now,
        })
        .run();

      const record = notifyChiefMessage(
        { db: s.db, hub: s.hub, user: s.user },
        {
          threadId,
          message:
            '原型在下面，按 `1/2/3` 切换方案。\n\n![model-picker-context.html](attachment:fnbTMA5JOTJubLB8IUKF-)',
          agent: { name: '总管', avatarUrl: null },
        },
      );

      expect(record.snippet).toContain(`attachment:fnbTMA5JOTJubLB8IUKF-`);
      const body = notificationDisplayText(record, 'zh').body;
      expect(body).not.toContain('attachment:');
      expect(body).not.toContain('![');
      expect(body).toContain('model-picker-context.html');
      expect(body).toContain('按 1/2/3 切换方案');
    } finally {
      s.dispose();
    }
  });

  test('the notification agent is the owner acting on its behalf; unread linkage GET notifications -> unreadThreadIds', async () => {
    const s = await withOarTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      lifecycleOutcome(s, s.sessionId, 'waiting_approval');
      const frame = await notificationFrames(stream)(3000);
      const ev = notificationEventSchema.parse(frame);
      expect(ev.notification.agent).toEqual({
        name: s.user.displayName,
        avatarUrl: s.user.avatarUrl,
      });

      const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/notifications`);
      const body = (await res.json()) as { unreadThreadIds: string[] };
      expect(body.unreadThreadIds).toContain(s.todoId);
    } finally {
      stream.close();
      s.dispose();
    }
  });
});
