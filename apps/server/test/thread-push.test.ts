import { ASK_USER_QUESTION_KIND, type TodoSourceKind, type TriggerSource } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as webpush from 'web-push';

vi.mock('web-push', { spy: true });

import {
  build,
  plan,
  project,
  pushDigestItem,
  pushSubscription,
  schedule,
  todo,
} from '../src/db/schema.js';
import { upsertMessage } from '../src/services/machines/machine-deps.js';
import { createTodo, getTodo, setTodoPhase } from '../src/services/tasks/todos.js';
import { bootServer, req } from './helpers.js';

function world(
  input: { triggerSource?: TriggerSource; sourceKind?: TodoSourceKind; userStarted?: boolean } = {},
) {
  const s = bootServer();
  s.db
    .insert(project)
    .values({
      id: 'project',
      name: 'Push tests',
      teamId: s.team.id,
      autonomy: {},
    })
    .run();
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId: 'project',
    title: 'Thread',
    spec: '',
    createdBy: input.userStarted === false ? null : s.user.id,
    ownerId: input.userStarted === false ? null : s.user.id,
    ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
  });
  s.db
    .insert(build)
    .values({
      id: 'build',
      todoId: record.id,
      triggerSource: input.triggerSource ?? 'user',
      withPlan: false,
      createdAt: Date.now(),
      prNumber: 42,
    })
    .run();
  if (input.triggerSource === 'schedule' && input.userStarted !== false) {
    s.db
      .insert(schedule)
      .values({
        id: 'recurring',
        teamId: s.team.id,
        projectId: 'project',
        todoId: record.id,
        kind: 'daily',
        tz: 'UTC',
        createdBy: s.user.id,
      })
      .run();
  }
  s.db
    .update(todo)
    .set({ latestBuildId: 'build', phase: 'building' })
    .where(eq(todo.id, record.id))
    .run();
  s.db
    .insert(pushSubscription)
    .values({
      id: 'sub',
      userId: s.user.id,
      teamId: s.team.id,
      endpoint: 'https://push.example/sub',
      p256dh: 'key',
      auth: 'auth',
      createdAt: Date.now(),
    })
    .run();
  return { ...s, record };
}

afterEach(() => vi.restoreAllMocks());

const sources = [null, 'github-issue', 'github-issue-self'] as const;
const terminalCases = (['user', 'chief', 'schedule'] as const).flatMap((triggerSource) =>
  sources.map((sourceKind) => ({ triggerSource, sourceKind })),
);

describe('terminal thread push routing (#1784: push only when a human is needed)', () => {
  test.each(terminalCases)(
    'failed never pushes to the person, the Coordinator owns it: $triggerSource / $sourceKind',
    ({ triggerSource, sourceKind }) => {
      const s = world({ triggerSource, ...(sourceKind ? { sourceKind } : {}) });
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      setTodoPhase(s.svc, s.record.id, 'failed');
      setTodoPhase(s.svc, s.record.id, 'failed');
      expect(send).not.toHaveBeenCalled();
      expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
    },
  );

  test('a repeated transient failure stays in the automatic retry loop and does not push', () => {
    const s = world();
    s.db
      .update(build)
      .set({ retryAttempt: 20, errorMessage: 'connection reset by peer' })
      .where(eq(build.id, 'build'))
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'failed');
    expect(getTodo(s.svc, s.record.id)?.retry?.state).toBe('scheduled');
    expect(send).not.toHaveBeenCalled();
    expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
  });
});

describe('human attention push', () => {
  test.each(['confirm'] as const)('human %s gate pushes once', (phase) => {
    const s = world();
    s.db
      .update(todo)
      .set({ phase: phase === 'confirm' ? 'planning' : 'building' })
      .where(eq(todo.id, s.record.id))
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, phase);
    setTodoPhase(s.svc, s.record.id, phase);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(send.mock.calls[0]?.[1])).notification.navigate).toBe(
      `cairn://todo/${s.record.id}`,
    );
  });

  test('an open plan decision pushes', () => {
    const s = world();
    s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
    s.db
      .insert(plan)
      .values({
        id: 'plan',
        buildId: 'build',
        version: 1,
        content: '## Decisions needed\n- Which target?',
        createdAt: Date.now(),
      })
      .run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, 'confirm');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('a worker question does not push to the person: the Coordinator owns it', () => {
    const s = world();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    const row = {
      id: 'question',
      conversationId: 'build',
      role: 'assistant' as const,
      createdAt: Date.now(),
      content: {
        kind: ASK_USER_QUESTION_KIND,
        requestId: 'question',
        status: 'pending',
        questions: [{ header: 'Decision', question: 'Which target?', options: [] }],
        answers: null,
      },
    };
    upsertMessage(s.svc, row);
    upsertMessage(s.svc, row);
    expect(send).not.toHaveBeenCalled();
  });
});

test.each([['confirm', '方案已就绪']] as const)(
  'preserves the Chinese title for %s',
  (phase, title) => {
    const s = world();
    if (phase === 'confirm')
      s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    setTodoPhase(s.svc, s.record.id, phase);
    expect(send).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(send.mock.calls[0]?.[1])) as {
      notification: { title: string };
    };
    expect(payload.notification.title).toBe(title);
  },
);

const viewingPresence = (activeThreadId: string, clientId: string) => ({
  clientId,
  kind: 'web' as const,
  focused: true,
  activeThreadId,
  screenLocked: false,
  systemIdleSec: 0,
  canNotify: true,
  seq: 1,
});

describe('thread viewing presence', () => {
  test.each([0, 74_999, 75_000] as const)(
    'presence age %d suppresses every push while a person is present',
    async (age) => {
      const s = world();
      const base = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(base);
      const response = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/presence`,
        viewingPresence(s.record.id, 'tab-a'),
      );
      expect(response.status).toBe(200);
      vi.spyOn(Date, 'now').mockReturnValue(base + age);
      const send = vi
        .spyOn(webpush, 'sendNotification')
        .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
      s.db
        .insert(plan)
        .values({
          id: 'plan-presence',
          buildId: 'build',
          version: 1,
          content: '## Decisions needed\n- Which target?',
          createdAt: Date.now(),
        })
        .run();
      s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
      setTodoPhase(s.svc, s.record.id, 'confirm');
      expect(send).toHaveBeenCalledTimes(age < 75_000 ? 0 : 1);
      const other = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: 'project',
        title: 'Other thread',
        spec: '',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db
        .insert(build)
        .values({
          id: 'other-build',
          todoId: other.id,
          triggerSource: 'user',
          withPlan: false,
          createdAt: Date.now(),
        })
        .run();
      s.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'other-build' })
        .where(eq(todo.id, other.id))
        .run();
      s.db
        .insert(plan)
        .values({
          id: 'plan-other',
          buildId: 'other-build',
          version: 1,
          content: '## Decisions needed\n- Which target?',
          createdAt: Date.now(),
        })
        .run();
      s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, other.id)).run();
      send.mockClear();
      setTodoPhase(s.svc, other.id, 'confirm');
      expect(send).toHaveBeenCalledTimes(age < 75_000 ? 0 : 1);
    },
  );

  test('clearing the only viewer immediately restores pushes', async () => {
    const s = world();
    const path = `/api/teams/${s.team.id}/presence`;
    expect((await req(s.app, 'POST', path, viewingPresence(s.record.id, 'tab-a'))).status).toBe(
      200,
    );
    const send = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    s.db
      .insert(plan)
      .values({
        id: 'plan-only-viewer',
        buildId: 'build',
        version: 1,
        content: '## Decisions needed\n- Which target?',
        createdAt: Date.now(),
      })
      .run();
    s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
    setTodoPhase(s.svc, s.record.id, 'confirm');
    expect(send).toHaveBeenCalledTimes(0);
    expect((await req(s.app, 'DELETE', path, { clientId: 'tab-a' })).status).toBe(200);
    const next = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: 'project',
      title: 'Next thread',
      spec: '',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .insert(build)
      .values({
        id: 'next-build',
        todoId: next.id,
        triggerSource: 'user',
        withPlan: false,
        createdAt: Date.now(),
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: 'next-build' })
      .where(eq(todo.id, next.id))
      .run();
    s.db
      .insert(plan)
      .values({
        id: 'plan-next',
        buildId: 'next-build',
        version: 1,
        content: '## Decisions needed\n- Which target?',
        createdAt: Date.now(),
      })
      .run();
    s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, next.id)).run();
    setTodoPhase(s.svc, next.id, 'confirm');
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      (await req(s.app, 'DELETE', '/api/teams/other/presence', { clientId: 'tab-a' })).status,
    ).toBe(404);
  });

  test('rejects invalid presence bodies and foreign teams or threads', async () => {
    const s = world();
    for (const body of [{}, { clientId: '' }, { clientId: 7 }]) {
      expect((await req(s.app, 'POST', `/api/teams/${s.team.id}/presence`, body)).status).toBe(400);
    }
    expect(
      (await req(s.app, 'POST', '/api/teams/other/presence', viewingPresence(s.record.id, 'tab-a')))
        .status,
    ).toBe(404);
    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/presence`,
          viewingPresence('missing', 'tab-a'),
        )
      ).status,
    ).toBe(404);
  });
});

test('clearing one tab retains suppression for another tab viewing the same thread', async () => {
  const s = world();
  const path = `/api/teams/${s.team.id}/presence`;
  for (const clientId of ['first', 'second'])
    expect((await req(s.app, 'POST', path, viewingPresence(s.record.id, clientId))).status).toBe(
      200,
    );
  expect((await req(s.app, 'DELETE', path, { clientId: 'first' })).status).toBe(200);
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  s.db
    .insert(plan)
    .values({
      id: 'plan-two-tabs',
      buildId: 'build',
      version: 1,
      content: '## Decisions needed\n- Which target?',
      createdAt: Date.now(),
    })
    .run();
  s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, s.record.id)).run();
  setTodoPhase(s.svc, s.record.id, 'confirm');
  expect(send).not.toHaveBeenCalled();
  expect((await req(s.app, 'DELETE', path, { clientId: 'second' })).status).toBe(200);
  const next = createTodo(s.svc, {
    teamId: s.team.id,
    projectId: 'project',
    title: 'Next after both tabs',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  s.db
    .insert(build)
    .values({
      id: 'next-two-tabs',
      todoId: next.id,
      triggerSource: 'user',
      withPlan: false,
      createdAt: Date.now(),
    })
    .run();
  s.db
    .insert(plan)
    .values({
      id: 'plan-next-two-tabs',
      buildId: 'next-two-tabs',
      version: 1,
      content: '## Decisions needed\n- Which target?',
      createdAt: Date.now(),
    })
    .run();
  s.db.update(todo).set({ phase: 'planning' }).where(eq(todo.id, next.id)).run();
  setTodoPhase(s.svc, next.id, 'confirm');
  expect(send).toHaveBeenCalledTimes(1);
});
