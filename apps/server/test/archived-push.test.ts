import { ASK_USER_QUESTION_KIND, type Phase } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import * as webpush from 'web-push';

vi.mock('web-push', { spy: true });

import {
  build,
  message,
  notification,
  project,
  pushDelivery,
  pushSubscription,
  todo,
} from '../src/db/schema.js';
import { processNotificationAwayDue } from '../src/integrations/notifications/notification-router.js';
import {
  listUnreadEntityIds,
  notifyTodo,
} from '../src/integrations/notifications/notifications.js';
import { pushToUserSafely } from '../src/integrations/notifications/push.js';
import { upsertMessage } from '../src/services/machines/machine-deps.js';
import { createTodo, setTodoPhase } from '../src/services/tasks/todos.js';
import { reconcileOwners } from '../src/system/owner.js';
import { bootServer, postProject, req } from './helpers.js';

async function world(phase: Phase = 'building') {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Archived task',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  s.db
    .insert(build)
    .values({
      id: 'archive-push-build',
      todoId: record.id,
      triggerSource: 'user',
      withPlan: false,
      prNumber: 42,
      createdAt: Date.now(),
    })
    .run();
  s.db
    .update(todo)
    .set({ phase, latestBuildId: 'archive-push-build' })
    .where(eq(todo.id, record.id))
    .run();
  s.db
    .insert(pushSubscription)
    .values({
      id: 'archive-push-sub',
      userId: s.user.id,
      teamId: s.team.id,
      endpoint: 'https://push.example/archive',
      p256dh: 'key',
      auth: 'auth',
      createdAt: Date.now(),
    })
    .run();
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  const payload = {
    title: 'Archived event',
    body: 'Archived event',
    href: `/app/todo/${record.id}`,
    tag: `${s.user.id}:${record.id}`,
  };
  return { ...s, record, send, payload };
}

afterEach(() => vi.restoreAllMocks());

test.each(['done', 'failed', 'needs_input'] as const)(
  'archived %s phase events remain silent without preventing reconciliation',
  async (phase) => {
    const s = await world(phase === 'needs_input' ? 'building' : 'building');
    expect((await req(s.app, 'POST', `/api/todos/${s.record.id}/archive`)).status).toBe(200);
    setTodoPhase(s.svc, s.record.id, phase);
    expect(s.send).not.toHaveBeenCalled();
    expect(s.db.select().from(todo).where(eq(todo.id, s.record.id)).get()).toMatchObject({
      phase,
      archivedAt: expect.any(Number),
    });
  },
);

test('the owner sweep sends nothing for a task archived before its phase changed', async () => {
  const s = await world();
  expect((await req(s.app, 'POST', `/api/todos/${s.record.id}/archive`)).status).toBe(200);
  s.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.id, s.record.id)).run();
  reconcileOwners(s.svc);
  expect(s.send).not.toHaveBeenCalled();
});

test('archiving the parent hides unread attention and stops new or pending desktop and push delivery', async () => {
  const s = await world();
  const publish = vi.spyOn(s.hub, 'publishNotification');
  for (const screenLocked of [false, true]) {
    const response = await req(s.app, 'POST', `/api/teams/${s.team.id}/presence`, {
      clientId: 'macbook',
      kind: 'desktop',
      focused: false,
      activeThreadId: null,
      screenLocked,
      systemIdleSec: 1,
      canNotify: true,
      seq: screenLocked ? 2 : 1,
    });
    expect(response.status).toBe(200);
  }
  const notice = notifyTodo(s.svc, s.record, 'plan_ready');
  expect(
    s.db.select().from(notification).where(eq(notification.id, notice.id)).get(),
  ).toMatchObject({ deliveryStatus: 'pending_away' });
  expect(listUnreadEntityIds(s.svc, s.team.id)).toEqual([s.record.id]);
  expect(publish).toHaveBeenCalledTimes(1);

  expect((await req(s.app, 'POST', `/api/projects/${s.record.projectId}/archive`)).status).toBe(
    200,
  );
  expect(listUnreadEntityIds(s.svc, s.team.id)).toEqual([]);
  processNotificationAwayDue(s.svc, notice.id, Date.now() + 60_000);
  notifyTodo(s.svc, s.record, 'build_review');
  pushToUserSafely(s.db, s.vapidKeys, s.user.id, s.team.id, s.payload);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(s.send).not.toHaveBeenCalled();

  expect((await req(s.app, 'POST', `/api/projects/${s.record.projectId}/unarchive`)).status).toBe(
    200,
  );
  expect(listUnreadEntityIds(s.svc, s.team.id)).toEqual([s.record.id]);
  s.dispose();
});

test('archived PR review entries create no push claim', async () => {
  const s = await world();
  if (s.record.projectId === null) throw new Error('expected projectId on test fixture');
  s.db
    .update(project)
    .set({ repoKind: 'github', githubRepo: 'owner/repository' })
    .where(eq(project.id, s.record.projectId))
    .run();
  expect((await req(s.app, 'POST', `/api/todos/${s.record.id}/archive`)).status).toBe(200);
  setTodoPhase(s.svc, s.record.id, 'done');
  expect(s.send).not.toHaveBeenCalled();
  expect(s.db.select().from(pushDelivery).all()).toHaveLength(0);
});

test('archived worker questions retain their transcript without pushing', async () => {
  const s = await world();
  expect((await req(s.app, 'POST', `/api/todos/${s.record.id}/archive`)).status).toBe(200);
  upsertMessage(s.svc, {
    id: 'archived-question',
    conversationId: 'archive-push-build',
    role: 'assistant',
    createdAt: Date.now(),
    content: JSON.stringify({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'archived-question',
      status: 'pending',
      questions: [{ header: 'Decision', question: 'Which option?', options: [] }],
      answers: null,
    }),
  });
  expect(s.send).not.toHaveBeenCalled();
  expect(
    s.db.select().from(message).where(eq(message.id, 'archived-question')).get(),
  ).toBeDefined();
});

test('direct thread notification helpers suppress archived tasks', async () => {
  const s = await world();
  expect((await req(s.app, 'POST', `/api/todos/${s.record.id}/archive`)).status).toBe(200);
  pushToUserSafely(s.db, s.vapidKeys, s.user.id, s.team.id, s.payload);
  expect(s.send).not.toHaveBeenCalled();
});
