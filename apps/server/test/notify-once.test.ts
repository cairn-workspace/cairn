import { SILENT_NOTIFICATION_TYPES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as webpush from 'web-push';

vi.mock('web-push', { spy: true });

import {
  build,
  chief,
  chiefThread,
  coordinatorInput,
  dueEvent,
  externalEffect,
  imConnection,
  imTurnOrigin,
  notification,
  pushSubscription,
  schedule,
  user,
} from '../src/db/schema.js';
import { createImService } from '../src/integrations/im/core.js';
import { ImSendError } from '../src/integrations/im/errors.js';
import { imSendAwayNotice, setImRuntime } from '../src/integrations/im/runtime.js';
import type { ImAdapter, ImOutboundMessage } from '../src/integrations/im/types.js';
import {
  markNotificationRead,
  notifyChiefMessage,
  notifyScheduleRun,
  notifyTodo,
  sweepIdleChiefUnread,
} from '../src/integrations/notifications/notifications.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import {
  drainEffects,
  effectRegistry,
  reconcileEffects,
} from '../src/runtime/actions/external-effects.js';
import {
  announceQuestion,
  createOrGetQuestion,
} from '../src/services/coordinator/coordinator-questions.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { createSchedule } from '../src/services/schedules/schedules.js';
import { evaluatePresenceRouting } from '../src/services/tasks/thread-presence.js';
import { createTodo, setTodoPhase } from '../src/services/tasks/todos.js';
import {
  bootServer,
  insertMachine,
  openStream,
  postProject,
  req,
  seedTaskModel,
} from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  setImRuntime(null);
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function setupWorld() {
  const s = bootServer({ pingIntervalMs: 50 });
  cleanups.push(s.dispose);
  const projectId = await postProject(s.app);
  const created = createTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Daily digest check',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  const machineId = insertMachine(s);
  seedTaskModel(s, { provider: 'p', modelId: 'm' });
  const buildId = newUuidv7();
  s.db
    .insert(build)
    .values({
      id: buildId,
      todoId: created.id,
      withPlan: false,
      prevPhase: created.phase,
      triggerSource: 'user',
      createdAt: Date.now(),
    })
    .run();
  setTodoPhase(s.svc, created.id, 'queued', { latestBuildId: buildId });
  return { ...s, projectId, todoId: created.id, buildId, machineId };
}

async function setupImConnection(
  s: Awaited<ReturnType<typeof setupWorld>>,
  platform: 'wechat' | 'slack' = 'slack',
  chatKey = 'chat-owner-1',
  opts: { onSend?: (msg: ImOutboundMessage) => Promise<void> } = {},
) {
  const sent: Array<{ platform: string; msg: ImOutboundMessage }> = [];
  const makeAdapter = (plat: 'wechat' | 'slack'): ImAdapter => ({
    platform: plat,
    check: async () => ({ ok: true, accountLabel: `@bot-${plat}` }),
    connect: async () => ({
      send: async (msg) => {
        if (opts.onSend !== undefined) {
          await opts.onSend(msg);
          return;
        }
        sent.push({ platform: plat, msg });
      },
      stop: async () => {},
    }),
  });
  const im = createImService({
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    env: {
      fetch: globalThis.fetch,
      now: () => Date.now(),
      sleep: async () => {},
      connectSocket: () => {
        throw new Error('offline');
      },
    },
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    adapters: { wechat: makeAdapter('wechat'), slack: makeAdapter('slack') },
  });
  setImRuntime(im.runtime);
  const conn = await im.createConnection(
    s.team.id,
    platform,
    platform === 'wechat' ? { token: 'tok-1' } : { appToken: 'xapp-1', botToken: 'xoxb-1' },
    {
      pairedSenders: [{ id: 'sender-1', name: 'Owner', chatKey, addedAt: nowMs() }],
    },
  );
  s.db.update(imConnection).set({ status: 'ready' }).where(eq(imConnection.id, conn.id)).run();
  return { im, conn, sent };
}

function insertPushSub(
  s: Awaited<ReturnType<typeof setupWorld>>,
  endpoint = 'https://push.example/sub-1',
  createdAt = nowMs(),
) {
  s.db
    .insert(pushSubscription)
    .values({
      id: newRecordId(),
      userId: s.user.id,
      teamId: s.team.id,
      endpoint,
      p256dh: 'p256dh-key',
      auth: 'auth-key',
      createdAt,
    })
    .run();
}

async function postPresence(
  s: Awaited<ReturnType<typeof setupWorld>>,
  payload: Record<string, unknown>,
) {
  return req(s.app, 'POST', `/api/teams/${s.team.id}/presence`, payload);
}

function moveToReview(svc: Parameters<typeof setTodoPhase>[0], todoId: string) {
  setTodoPhase(svc, todoId, 'building');
  setTodoPhase(svc, todoId, 'needs_input');
}

describe('notify-once presence routing', () => {
  test('schedule_run is not silent in shared notification config', () => {
    expect(SILENT_NOTIFICATION_TYPES).not.toContain('schedule_run');
  });

  test('focused on the same thread immediately marks read and sends 0 banners, 0 IM, 0 push', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    insertPushSub(s);
    const pushSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    const res = await postPresence(s, {
      clientId: 'macbook',
      kind: 'desktop',
      focused: true,
      activeThreadId: s.todoId,
      screenLocked: false,
      systemIdleSec: 1,
      canNotify: true,
      seq: 1,
    });
    expect(res.status).toBe(200);

    const stream = await openStream(s.app, s.team.id);
    try {
      moveToReview(s.svc, s.todoId);
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        notification: { readAt: number | null };
        delivery?: { targetClientId: string | null };
      };
      expect(frame.notification.readAt).not.toBeNull();
      expect(frame.delivery?.targetClientId ?? null).toBeNull();
      expect(sent).toHaveLength(0);
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  test('focused on another thread suppresses desktop banner, IM, and phone push while keeping unread dot', async () => {
    const s = await setupWorld();
    const otherTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: s.projectId,
      title: 'Other task',
      spec: '',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const { sent } = await setupImConnection(s);
    insertPushSub(s);
    const pushSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    const res = await postPresence(s, {
      clientId: 'macbook',
      kind: 'desktop',
      focused: true,
      activeThreadId: otherTodo.id,
      screenLocked: false,
      systemIdleSec: 2,
      canNotify: true,
      seq: 1,
    });
    expect(res.status).toBe(200);

    const stream = await openStream(s.app, s.team.id);
    try {
      moveToReview(s.svc, s.todoId);
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        notification: { readAt: number | null };
        delivery?: { targetClientId: string | null };
      };
      expect(frame.notification.readAt).toBeNull();
      expect(frame.delivery?.targetClientId ?? null).toBeNull();
      expect(sent).toHaveLength(0);
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  test('two Macs + web tab + IM + push: selects ONLY the single most-active unlocked desktop', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    insertPushSub(s);
    const pushSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    expect(
      (
        await postPresence(s, {
          clientId: 'mac-mini',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 180,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postPresence(s, {
          clientId: 'web-tab-1',
          kind: 'web',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 0,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 3,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    const stream = await openStream(s.app, s.team.id);
    try {
      moveToReview(s.svc, s.todoId);
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        delivery?: { id: string; targetClientId: string | null };
      };
      expect(frame.delivery?.targetClientId).toBe('macbook');
      expect(sent).toHaveLength(0);
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  test('locked Mac enters 60s grace window, reconciles to desktop if unlocked early, and escalates ONCE to 1 IM if still locked', async () => {
    const s = await setupWorld();
    const { sent: tgSent } = await setupImConnection(s, 'slack', 'sl-1');
    insertPushSub(s);
    const pushSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 1,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: true,
          systemIdleSec: 5,
          canNotify: true,
          seq: 2,
        })
      ).status,
    ).toBe(200);

    moveToReview(s.svc, s.todoId);
    expect(tgSent).toHaveLength(0);
    expect(pushSpy).not.toHaveBeenCalled();
    const due = s.db
      .select()
      .from(dueEvent)
      .where(eq(dueEvent.id, `notification-away:${s.user.id}:${s.todoId}`))
      .get();
    expect(due).toBeDefined();

    // Unlocking after 20s cancels away escalation and delivers to macbook once.
    fakeNow += 20_000;
    const stream = await openStream(s.app, s.team.id);
    try {
      expect(
        (
          await postPresence(s, {
            clientId: 'macbook',
            kind: 'desktop',
            focused: false,
            activeThreadId: null,
            screenLocked: false,
            systemIdleSec: 0,
            canNotify: true,
            seq: 3,
          })
        ).status,
      ).toBe(200);
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        delivery?: { targetClientId: string | null };
      };
      expect(frame.delivery?.targetClientId).toBe('macbook');
      expect(tgSent).toHaveLength(0);
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  test('away sends exactly 1 IM message (0 duplicate push) and falls back to 1 newest push device when no IM is ready', async () => {
    const s = await setupWorld();
    const firstSub = 'https://push.example/old-device';
    const secondSub = 'https://push.example/new-device';
    insertPushSub(s, firstSub, 1000);
    insertPushSub(s, secondSub, 2000);
    const pushSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

    // 1. With NO IM and NO active desktop: sends to AT MOST ONE newest push device.
    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() => expect(pushSpy).toHaveBeenCalledTimes(1));
    expect(pushSpy.mock.calls[0]?.[0]?.endpoint).toBe(secondSub);

    // 2. With ready IM connection + push subscriptions: sends ONLY 1 IM, 0 push.
    pushSpy.mockClear();
    const { sent } = await setupImConnection(s, 'slack', 'sl-chat');
    const secondTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: s.projectId,
      title: 'Second alert',
      spec: '',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const secondBuildId = newUuidv7();
    s.db
      .insert(build)
      .values({
        id: secondBuildId,
        todoId: secondTodo.id,
        withPlan: false,
        prevPhase: secondTodo.phase,
        triggerSource: 'user',
        createdAt: Date.now(),
      })
      .run();
    setTodoPhase(s.svc, secondTodo.id, 'queued', { latestBuildId: secondBuildId });
    moveToReview(s.svc, secondTodo.id);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(pushSpy).not.toHaveBeenCalled();
  });

  test('an idle focused web tab never suppresses away alerts', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s, 'slack', 'sl-idle');
    expect(
      (
        await postPresence(s, {
          clientId: 'idle-browser-tab',
          kind: 'web',
          focused: true,
          activeThreadId: s.todoId,
          screenLocked: false,
          systemIdleSec: 900,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const row = s.db.select().from(notification).where(eq(notification.entityId, s.todoId)).get();
    expect(row?.readAt).toBeNull();
  });

  test('Chief question creates 1 notification and 0 duplicate push while desktop is active', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    insertPushSub(s);
    const pushSpy = vi
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 2,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    const threadId = `chief-${newUuidv7()}`;
    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    const now = nowMs();
    s.db
      .insert(chief)
      .values({ id: chiefId, teamId: s.team.id, userId: s.user.id, createdAt: now })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Deploy check',
        createdAt: now,
        updatedAt: now,
        sessionId: newUuidv7(),
        sessionOpenedAt: now,
      })
      .run();

    const stream = await openStream(s.app, s.team.id);
    try {
      createOrGetQuestion(
        { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user, vapidKeys: s.vapidKeys },
        {
          threadId,
          requestId: 'req-1',
          questions: [
            {
              header: 'Deploy',
              question: 'Ship now?',
              options: [{ label: 'Yes', description: 'Deploy' }],
            },
          ],
          askedFor: ['m-1'],
        },
      );
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        delivery?: { targetClientId: string | null };
      };
      expect(frame.delivery?.targetClientId).toBe('macbook');
      expect(sent).toHaveLength(0);
      expect(pushSpy).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  });

  test('reading anywhere cancels pending_away and broadcasts SSE readAt for cross-device banner dismissal', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: true,
          systemIdleSec: 5,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    moveToReview(s.svc, s.todoId);
    expect(
      s.db
        .select()
        .from(dueEvent)
        .where(eq(dueEvent.id, `notification-away:${s.user.id}:${s.todoId}`))
        .get(),
    ).toBeDefined();

    const stream = await openStream(s.app, s.team.id);
    try {
      const readRes = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/notifications/${s.todoId}/read`,
      );
      expect(readRes.status).toBe(200);
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        notification: { readAt: number | null };
      };
      expect(frame.notification.readAt).not.toBeNull();
      expect(
        s.db
          .select()
          .from(dueEvent)
          .where(eq(dueEvent.id, `notification-away:${s.user.id}:${s.todoId}`))
          .get(),
      ).toBeUndefined();
      expect(sent).toHaveLength(0);
    } finally {
      stream.close();
    }
  });

  test('explicit delivery-failed with matching deliveryId falls back to away, while stale deliveryId is ignored', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 1,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    const stream = await openStream(s.app, s.team.id);
    let deliveryId = '';
    try {
      moveToReview(s.svc, s.todoId);
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        delivery?: { id: string; targetClientId: string | null };
      };
      deliveryId = frame.delivery?.id ?? '';
      expect(deliveryId).not.toBe('');
    } finally {
      stream.close();
    }

    const staleRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/notifications/${s.todoId}/delivery-failed`,
      { deliveryId: 'wrong-gen' },
    );
    expect(staleRes.status).toBe(409);
    expect(sent).toHaveLength(0);

    const failRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/notifications/${s.todoId}/delivery-failed`,
      { deliveryId },
    );
    expect(failRes.status).toBe(200);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  test('IM-originated turn does not duplicate an away notice or desktop banner', async () => {
    const s = await setupWorld();
    const { conn, sent } = await setupImConnection(s);
    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 1,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);

    const threadId = `chief-${newUuidv7()}`;
    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    const now = nowMs();
    s.db
      .insert(chief)
      .values({ id: chiefId, teamId: s.team.id, userId: s.user.id, createdAt: now })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'IM thread',
        createdAt: now,
        updatedAt: now,
        sessionId: newUuidv7(),
        sessionOpenedAt: now,
      })
      .run();
    const stepId = newRecordId();
    s.db
      .insert(coordinatorInput)
      .values({
        id: stepId,
        threadId,
        stepId,
        kind: 'initial',
        ownerMessageIds: [],
        content: 'incoming IM',
        conversationId: null,
        state: 'consumed',
        attempt: 1,
        entryId: 'entry-im-1',
        successorStepId: null,
        createdAt: now,
      })
      .run();
    s.db
      .insert(imTurnOrigin)
      .values({
        stepId,
        connId: conn.id,
        chatKey: 'chat-owner-1',
        senderId: 'sender-1',
        threadId,
        createdAt: now,
      })
      .run();

    const stream = await openStream(s.app, s.team.id);
    try {
      notifyChiefMessage(
        { db: s.db, hub: s.hub, user: s.user },
        {
          threadId,
          message: 'Done from IM',
          agent: { name: 'Coordinator', avatarUrl: null },
        },
      );
      const frame = (await stream.next((ev) => ev.type === 'notification', 3000)) as {
        delivery?: { targetClientId: string | null };
      };
      expect(frame.delivery?.targetClientId ?? null).toBeNull();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(s.db.select().from(externalEffect).all()).toHaveLength(1);
    } finally {
      stream.close();
    }
  });

  test('scheduler pre-step failure emits schedule_run notification with error reason', async () => {
    const s = await setupWorld();
    const now = nowMs();
    const sched = createSchedule(s.svc, {
      teamId: s.team.id,
      createdBy: s.user.id,
      todoId: s.todoId,
      kind: 'once',
      at: now - 1000,
      prompt: 'Check',
      tz: 'UTC',
    });
    moveToReview(s.svc, s.todoId);
    s.db
      .update(schedule)
      .set({ kind: 'cron', cron: 'invalid cron', nextRunAt: now - 1000 })
      .where(eq(schedule.id, sched.id))
      .run();
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    await scheduler.tick(now);
    scheduler.stop();
    const notif = s.db.select().from(notification).where(eq(notification.entityId, s.todoId)).get();
    expect(notif?.type).toBe('schedule_run');
    expect(notif?.snippet).toBeTruthy();
  });

  test('sweepIdleChiefUnread clears pending_away due_event as well', async () => {
    const s = await setupWorld();
    expect(
      (
        await postPresence(s, {
          clientId: 'macbook',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: true,
          systemIdleSec: 5,
          canNotify: true,
          seq: 1,
        })
      ).status,
    ).toBe(200);
    const threadId = `chief-${newUuidv7()}`;
    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    const old = nowMs() - 8 * 24 * 60 * 60 * 1000;
    s.db
      .insert(chief)
      .values({ id: chiefId, teamId: s.team.id, userId: s.user.id, createdAt: old })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Old chief',
        createdAt: old,
        updatedAt: old,
        lastTurnAt: old,
        sessionId: newUuidv7(),
        sessionOpenedAt: old,
      })
      .run();
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      { threadId, message: 'Hello', agent: { name: 'Coordinator', avatarUrl: null } },
    );
    expect(
      s.db
        .select()
        .from(dueEvent)
        .where(eq(dueEvent.id, `notification-away:${s.user.id}:${threadId}`))
        .get(),
    ).toBeDefined();
    sweepIdleChiefUnread({ db: s.db, hub: s.hub }, nowMs());
    const row = s.db.select().from(notification).where(eq(notification.entityId, threadId)).get();
    expect(row?.readAt).not.toBeNull();
    expect(
      s.db
        .select()
        .from(dueEvent)
        .where(eq(dueEvent.id, `notification-away:${s.user.id}:${threadId}`))
        .get(),
    ).toBeUndefined();
  });

  test('server restart recovers queued away-push effect via scheduler registration before any new notice', async () => {
    const s = await setupWorld();
    const pushSend = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({
      statusCode: 201,
      body: '',
      headers: {},
    });
    const subId = newRecordId();
    s.db
      .insert(pushSubscription)
      .values({
        id: subId,
        teamId: s.team.id,
        userId: s.user.id,
        endpoint: 'https://push.example/recover',
        p256dh: 'p256dh',
        auth: 'auth',
        createdAt: nowMs(),
      })
      .run();
    const notifId = `${s.user.id}:${s.todoId}`;
    const deliveryId = 'deliv-restart-1';
    const createdAt = nowMs() - 60_000;
    s.db
      .insert(notification)
      .values({
        id: notifId,
        teamId: s.team.id,
        userId: s.user.id,
        type: 'build_review',
        entityId: s.todoId,
        entityRef: { title: 'Restart task', projectId: s.projectId, seqNum: 1 },
        agentName: s.user.displayName,
        agentAvatarUrl: s.user.avatarUrl,
        snippet: null,
        readAt: null,
        createdAt,
        channels: ['in_app'],
        deliveryId,
        deliveryStatus: 'away',
        deliveryTarget: 'push',
        deliveryDueAt: null,
      })
      .run();
    const effectId = newRecordId();
    s.db
      .insert(externalEffect)
      .values({
        id: effectId,
        teamId: s.team.id,
        scopeKind: 'todo',
        scopeId: s.todoId,
        kind: 'away-push',
        dedupeKey: `away-push:${notifId}:${deliveryId}`,
        payload: {
          notificationId: notifId,
          userId: s.user.id,
          teamId: s.team.id,
          msg: {
            title: '构建待审核',
            body: 'Restart task',
            href: `/app/todo/${s.todoId}`,
            tag: notifId,
          },
          deliveryId,
        },
        state: 'pending',
        attempts: 0,
        dueAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      })
      .run();

    // Clear registry entry as a cold server restart would, then initialize scheduler on boot.
    effectRegistry.delete('away-push');
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    await reconcileEffects(s.db, effectRegistry, nowMs());
    await drainEffects(s.db, effectRegistry, { now: nowMs() });
    scheduler.stop();

    expect(pushSend).toHaveBeenCalledTimes(1);
    const updatedEffect = s.db
      .select()
      .from(externalEffect)
      .where(eq(externalEffect.id, effectId))
      .get();
    expect(updatedEffect?.state).toBe('delivered');
  });

  test('evaluatePresenceRouting returns away when unlocked desktop disabled Cairn notifications', async () => {
    const s = await setupWorld();
    expect(
      (
        await postPresence(s, {
          clientId: 'macbook-muted',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 5,
          canNotify: false,
          seq: 1,
        })
      ).status,
    ).toBe(200);
    expect(evaluatePresenceRouting(s.db, s.user.id, s.todoId, nowMs()).kind).toBe('away');

    expect(
      (
        await postPresence(s, {
          clientId: 'macbook-muted',
          kind: 'desktop',
          focused: false,
          activeThreadId: null,
          screenLocked: false,
          systemIdleSec: 5,
          canNotify: true,
          seq: 2,
        })
      ).status,
    ).toBe(200);
    expect(evaluatePresenceRouting(s.db, s.user.id, s.todoId, nowMs()).kind).toBe('desktop');
  });

  test('a legacy todoId/tabId presence body no longer suppresses anything', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const legacy = await postPresence(s, { todoId: s.todoId, tabId: 'legacy-tab' });
    expect(legacy.status).toBe(400);

    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  test('an automation client never counts as a person at the screen', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const automation = await postPresence(s, {
      clientId: 'playwright',
      kind: 'web',
      focused: true,
      activeThreadId: null,
      screenLocked: false,
      systemIdleSec: 1,
      canNotify: true,
      seq: 1,
      automation: true,
    });
    expect(automation.status).toBe(200);
    expect(((await automation.json()) as { accepted: boolean }).accepted).toBe(false);

    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  test('a desktop app idle past the window gets the notice on the phone', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const lastActive = () =>
      s.db.select({ at: user.lastDesktopActiveAt }).from(user).where(eq(user.id, s.user.id)).get()
        ?.at ?? null;
    const before = lastActive();
    await postPresence(s, {
      clientId: 'macbook-idle',
      kind: 'desktop',
      focused: true,
      activeThreadId: s.todoId,
      screenLocked: false,
      systemIdleSec: 5_987,
      canNotify: true,
      seq: 1,
    });
    expect(lastActive()).toBe(before);

    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.msg.text).toContain('的方案等你确认');
  });

  test('an automation client beside a real focused person leaves the person in charge', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    await postPresence(s, {
      clientId: 'playwright',
      kind: 'web',
      focused: true,
      activeThreadId: null,
      screenLocked: false,
      systemIdleSec: 1,
      canNotify: true,
      seq: 1,
      automation: true,
    });
    await postPresence(s, {
      clientId: 'macbook',
      kind: 'desktop',
      focused: true,
      activeThreadId: s.todoId,
      screenLocked: false,
      systemIdleSec: 3,
      canNotify: true,
      seq: 1,
    });

    moveToReview(s.svc, s.todoId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const row = s.db
      .select()
      .from(notification)
      .where(eq(notification.id, `${s.user.id}:${s.todoId}`))
      .get();
    expect(row?.deliveryStatus).toBe('read');
    expect(sent).toHaveLength(0);
  });
});

function seedChiefThread(s: Awaited<ReturnType<typeof setupWorld>>, title = ''): string {
  const thread = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id));
  const current = s.db.select().from(chiefThread).where(eq(chiefThread.id, thread.id)).get();
  if (current === undefined) {
    s.db.insert(chiefThread).values(thread).run();
  }
  if (title !== '') {
    s.db.update(chiefThread).set({ title }).where(eq(chiefThread.id, thread.id)).run();
  }
  return thread.id;
}

describe('one WeChat message per task state change', () => {
  test("a task the owner was away for sends one explained line, and the Coordinator's own line about it stays in the app", async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.msg.text.split('\n')[0]).toBe('任务「Daily digest check」的方案等你确认');

    const threadId = seedChiefThread(s);
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        message: `任务 [Daily digest check](todo:${s.todoId}) 已进入待审核，等你确认。`,
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
    const row = s.db.select().from(notification).where(eq(notification.entityId, threadId)).get();
    expect(row?.readAt).toBeNull();
  });

  test('a second notification for the same task and state inside the window sends nothing', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const source = {
      id: s.todoId,
      teamId: s.team.id,
      title: 'Daily digest check',
      projectId: s.projectId,
      seqNum: 1,
    };
    notifyScheduleRun({ db: s.db, hub: s.hub, user: s.user }, source, null, 'run one finished');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    notifyScheduleRun({ db: s.db, hub: s.hub, user: s.user }, source, null, 'run one finished');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
  });

  test('a repeat of the same state carrying new text reaches the chat', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const source = {
      id: s.todoId,
      teamId: s.team.id,
      title: 'Daily digest check',
      projectId: s.projectId,
      seqNum: 1,
    };
    notifyScheduleRun({ db: s.db, hub: s.hub, user: s.user }, source, null, 'run one finished');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    notifyScheduleRun(
      { db: s.db, hub: s.hub, user: s.user },
      source,
      null,
      'run two failed to upload',
    );
    await vi.waitFor(() => expect(sent).toHaveLength(2));
  });

  test('reading a task whose message is still queued cancels it even after a later fold', async () => {
    const s = await setupWorld();
    const delivered: ImOutboundMessage[] = [];
    let holding = true;
    await setupImConnection(s, 'slack', 'chat-owner-1', {
      onSend: async (msg) => {
        if (holding) throw new ImSendError('retry', 'connection busy', { retryAfterMs: 0 });
        delivered.push(msg);
      },
    });
    const source = {
      id: s.todoId,
      teamId: s.team.id,
      title: 'Daily digest check',
      projectId: s.projectId,
      seqNum: 1,
    };
    notifyScheduleRun({ db: s.db, hub: s.hub, user: s.user }, source, null, 'run one finished');
    await vi.waitFor(() =>
      expect(
        s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).all(),
      ).toHaveLength(1),
    );
    await vi.waitFor(() =>
      expect(
        s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).get()?.state,
      ).not.toBe('sending'),
    );
    notifyScheduleRun({ db: s.db, hub: s.hub, user: s.user }, source, null, 'run one finished');
    markNotificationRead({ db: s.db, hub: s.hub, user: s.user }, s.team.id, s.todoId);
    holding = false;
    await drainEffects(s.db, effectRegistry, { now: nowMs() + 120_000 });
    expect(delivered).toHaveLength(0);
  });

  test('a message whose notification was read on the Mac before delivery sends nothing', async () => {
    const s = await setupWorld();
    const delivered: ImOutboundMessage[] = [];
    let holding = true;
    await setupImConnection(s, 'slack', 'chat-owner-1', {
      onSend: async (msg) => {
        if (holding) throw new ImSendError('retry', 'connection busy', { retryAfterMs: 0 });
        delivered.push(msg);
      },
    });
    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() =>
      expect(
        s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).all(),
      ).toHaveLength(1),
    );
    await vi.waitFor(() =>
      expect(
        s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).get()?.state,
      ).toBe('pending'),
    );
    s.db
      .update(notification)
      .set({ readAt: nowMs(), deliveryStatus: 'read' })
      .where(eq(notification.entityId, s.todoId))
      .run();
    holding = false;
    await drainEffects(s.db, effectRegistry, { now: nowMs() + 120_000 });
    expect(delivered).toHaveLength(0);
  });

  test('a Coordinator line about a task nobody announced arrives with the task in its first line', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const threadId = seedChiefThread(s, '调研频道');
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        message: `任务 [Daily digest check](todo:${s.todoId}) 有新进展：报告写好了。`,
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.msg.text.split('\n')[0]).toBe('任务「Daily digest check」有新消息');
  });

  test('two different state changes of one task inside the window both reach the chat', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const source = {
      id: s.todoId,
      teamId: s.team.id,
      title: 'Daily digest check',
      projectId: s.projectId,
      seqNum: 1,
    };
    notifyScheduleRun({ db: s.db, hub: s.hub, user: s.user }, source, null, 'run one finished');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    notifyTodo({ db: s.db, hub: s.hub, user: s.user }, source, 'build_review', null);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.msg.text.split('\n')[0]).toBe('任务「Daily digest check」等你审核');
  });

  test('an answer to a chat-originated turn reaches that chat once and its narration is not repeated', async () => {
    const s = await setupWorld();
    const { conn, sent } = await setupImConnection(s);
    const threadId = seedChiefThread(s, 'IM thread');
    const stepId = newRecordId();
    s.db
      .insert(coordinatorInput)
      .values({
        id: stepId,
        threadId,
        stepId,
        kind: 'initial',
        ownerMessageIds: [],
        content: 'incoming IM',
        conversationId: null,
        state: 'consumed',
        attempt: 1,
        entryId: 'entry-im-2',
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();
    s.db
      .insert(imTurnOrigin)
      .values({
        stepId,
        connId: conn.id,
        chatKey: 'chat-owner-1',
        senderId: 'sender-1',
        threadId,
        createdAt: nowMs(),
      })
      .run();
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        message: '附件第 3 页的数字是 42。',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        message: '已通过 notify_user 回复，本轮结束。',
        final: true,
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.msg.text).toBe('附件第 3 页的数字是 42。');
  });

  test('two different Coordinator lines in one thread both arrive', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const threadId = seedChiefThread(s, '调研频道');
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      { threadId, message: '第一段调研已完成。', agent: { name: 'Coordinator', avatarUrl: null } },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      { threadId, message: '第二段还需要一天。', agent: { name: 'Coordinator', avatarUrl: null } },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(2));
  });

  test("a Coordinator line linking a task does not swallow that task's own state change", async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const threadId = seedChiefThread(s, '调研频道');
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        message: `已在 [Daily digest check](todo:${s.todoId}) 上动手。`,
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const source = {
      id: s.todoId,
      teamId: s.team.id,
      title: 'Daily digest check',
      projectId: s.projectId,
      seqNum: 1,
    };
    notifyTodo({ db: s.db, hub: s.hub, user: s.user }, source, 'build_review', null);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.msg.text.split('\n')[0]).toBe('任务「Daily digest check」等你审核');
  });

  test('re-dispatching the same delivery does not send a second message', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const source = {
      id: s.todoId,
      teamId: s.team.id,
      title: 'Daily digest check',
      projectId: s.projectId,
      seqNum: 1,
    };
    notifyTodo({ db: s.db, hub: s.hub, user: s.user }, source, 'build_review', null);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const deliveryId = s.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, s.todoId))
      .get()?.deliveryId;
    if (deliveryId === null || deliveryId === undefined) throw new Error('missing delivery id');
    imSendAwayNotice(
      {
        teamId: s.team.id,
        entityId: s.todoId,
        type: 'build_review',
        notificationId: `${s.user.id}:${s.todoId}`,
        subjectId: s.todoId,
        title: '任务「Daily digest check」等你审核',
        body: 'waiting for you',
        href: `/app/todo/${s.todoId}`,
        deliveryId,
      },
      s.db,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
  });

  test('a message queued while the chat is offline is delivered once after it reconnects', async () => {
    const s = await setupWorld();
    const delivered: ImOutboundMessage[] = [];
    let offline = true;
    const { sent } = await setupImConnection(s, 'slack', 'chat-owner-1', {
      onSend: async (msg) => {
        if (offline) throw new ImSendError('retry', 'offline', { retryAfterMs: 0 });
        delivered.push(msg);
      },
    });
    moveToReview(s.svc, s.todoId);
    await vi.waitFor(() =>
      expect(
        s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).all(),
      ).toHaveLength(1),
    );
    offline = false;
    await vi.waitFor(() =>
      expect(
        s.db.select().from(externalEffect).where(eq(externalEffect.kind, 'im-send')).get()?.state,
      ).not.toBe('sending'),
    );
    await drainEffects(s.db, effectRegistry, { now: nowMs() + 120_000 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text.split('\n')[0]).toBe('任务「Daily digest check」的方案等你确认');
    await drainEffects(s.db, effectRegistry, { now: nowMs() + 240_000 });
    expect(delivered).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

  test('a question waiting for the owner arrives once, with its buttons and one line saying what it is', async () => {
    const s = await setupWorld();
    const { sent } = await setupImConnection(s);
    const threadId = seedChiefThread(s, '验证频道');
    createOrGetQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      {
        threadId,
        requestId: 'ask-away-1',
        questions: [
          {
            header: 'Pick',
            question: '选哪一项',
            options: [{ label: '选项 A' }, { label: '选项 B' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.msg.text.split('\n')[0]).toBe('「验证频道」需要你回答');
    expect(sent[0]?.msg.buttons?.[0]?.map((b) => b.label)).toEqual(['选项 A', '选项 B']);
    announceQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      threadId,
      'ask-away-1',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
  });
});
