import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { notification, session, todo } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import {
  clearDismissibleNotifications,
  isNotificationLockedFromClear,
} from '../src/services/notifications/notifications.js';
import {
  DEFAULT_MOBILE_PUSH_MODE,
  shouldDeliverMobilePush,
} from '../src/services/notifications/push.js';
import { listNeedsYou } from '../src/services/tasks/needs-you.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('Area 4 (Server): 5-Layer Notification Restraint', () => {
  test('mobile push defaults to needs-input only', () => {
    expect(DEFAULT_MOBILE_PUSH_MODE).toBe('needs-input');
    expect(shouldDeliverMobilePush({ type: 'build_question' })).toBe(true);
    expect(shouldDeliverMobilePush({ type: 'build_approval' })).toBe(true);
    expect(shouldDeliverMobilePush({ type: 'todo_done' })).toBe(false);
    expect(shouldDeliverMobilePush({ type: 'todo_done', pushMode: 'all' })).toBe(true);
    expect(shouldDeliverMobilePush({ type: 'build_question', pushMode: 'off' })).toBe(false);
  });

  test('listNeedsYou filters out dispatched child workers while keeping top-level owner tasks', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'needs-you-filter');
    const chiefRow = ensureChief(s.svc, s.team.id);
    const parentThread = coordinatorThreadRow(s.svc, chiefRow);

    const parentTodo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Top-level owner task',
        spec: 'Needs owner input',
      })
    ).json()) as { id: string };

    const childTodo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Child worker task',
        spec: 'Spawned by coordinator',
      })
    ).json()) as { id: string };

    // Put both into needs_input
    s.db.update(todo).set({ phase: 'confirm' }).where(eq(todo.id, parentTodo.id)).run();

    const childSessionId = 'child-sess-1';
    s.db
      .insert(session)
      .values({
        id: childSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        parentChiefThreadId: parentThread.id,
        status: 'waiting_question',
        epochCursors: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'confirm', latestBuildId: childSessionId })
      .where(eq(todo.id, childTodo.id))
      .run();

    const needsYou = listNeedsYou({ db: s.db }, s.team.id);
    const ids = needsYou.current.map((item) => item.todo.id);
    expect(ids).toContain(parentTodo.id);
    expect(ids).not.toContain(childTodo.id);
  });

  test('clearDismissibleNotifications locks unresolved needs-input notifications from accidental Clear', () => {
    const s = boot();
    const now = Date.now();

    s.db
      .insert(notification)
      .values([
        {
          id: `${s.user.id}:n-done`,
          teamId: s.team.id,
          userId: s.user.id,
          type: 'todo_done',
          entityId: 'todo-1',
          entityRef: { title: 'Done task', projectId: null, seqNum: null },
          agentName: 'Cairn',
          agentAvatarUrl: null,
          snippet: 'Finished',
          notice: null,
          readAt: null,
          createdAt: now,
          channels: ['in_app'],
          deliveryStatus: 'desktop',
          deliveryId: null,
        },
        {
          id: `${s.user.id}:n-question`,
          teamId: s.team.id,
          userId: s.user.id,
          type: 'build_review',
          entityId: 'todo-2',
          entityRef: { title: 'Waiting question', projectId: null, seqNum: null },
          agentName: 'Cairn',
          agentAvatarUrl: null,
          snippet: 'Which DB?',
          notice: null,
          readAt: null,
          createdAt: now,
          channels: ['in_app'],
          deliveryStatus: 'desktop',
          deliveryId: null,
        },
      ])
      .run();

    expect(isNotificationLockedFromClear({ type: 'build_review', readAt: null })).toBe(true);
    expect(isNotificationLockedFromClear({ type: 'todo_done', readAt: null })).toBe(false);

    const res = clearDismissibleNotifications({ db: s.db, user: s.user }, s.team.id, now + 1000);
    expect(res.clearedIds).toEqual([`${s.user.id}:n-done`]);
    expect(res.lockedIds).toEqual([`${s.user.id}:n-question`]);

    const qRow = s.db
      .select()
      .from(notification)
      .where(eq(notification.id, `${s.user.id}:n-question`))
      .get()!;
    expect(qRow.readAt).toBeNull();
  });
});
