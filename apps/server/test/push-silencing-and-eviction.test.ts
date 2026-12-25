import { createECDH, randomBytes } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import * as webpush from 'web-push';

vi.mock('web-push', { spy: true });

import { externalEffect, pushDigestItem, pushSubscription } from '../src/db/schema.js';
import {
  isSilencedTodoPush,
  pushToUserSafely,
  queuePushDigest,
  sweepPushDigest,
} from '../src/services/notifications/push.js';
import { entityIdFromHref } from '../src/services/tasks/thread-presence.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, postProject, req } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

function insertSubscription(
  s: ReturnType<typeof bootServer>,
  endpoint = 'https://push.example/sub-1',
) {
  s.db
    .insert(pushSubscription)
    .values({
      id: `sub-${Math.random().toString(36).slice(2)}`,
      userId: s.user.id,
      teamId: s.team.id,
      endpoint,
      p256dh: 'key',
      auth: 'auth',
      createdAt: Date.now(),
    })
    .run();
}

test('deleting a todo clears pending push digest items and cancels pending web-push effects', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Ephemeral task',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  insertSubscription(s);
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  const msg = {
    title: 'Task event',
    body: 'Update',
    href: `/app/todo/${record.id}?from=push`,
    tag: `${s.user.id}:${record.id}:deleted`,
  };

  queuePushDigest(s.db, s.user.id, s.team.id, msg);
  expect(s.db.select().from(pushDigestItem).all()).toHaveLength(1);
  pushToUserSafely(s.db, s.vapidKeys, s.user.id, s.team.id, msg, undefined, {
    commitEffects: { hubs: { hub: s.hub }, schedule: () => {}, defer: undefined },
  });
  expect(
    s.db
      .select()
      .from(externalEffect)
      .all()
      .filter((e) => e.state === 'pending'),
  ).toHaveLength(1);

  expect((await req(s.app, 'DELETE', `/api/todos/${record.id}`)).status).toBe(204);

  await sweepPushDigest(s.db, s.vapidKeys);
  expect(send).not.toHaveBeenCalled();
  expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
  expect(
    s.db
      .select()
      .from(externalEffect)
      .all()
      .filter((e) => e.state === 'pending'),
  ).toHaveLength(0);
});

test('archived todo links with query, hash, or percent-encoding remain silenced', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Archived query task',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  insertSubscription(s);
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

  expect((await req(s.app, 'POST', `/api/todos/${record.id}/archive`)).status).toBe(200);

  const encodedId = record.id.replace(/^(.)/, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
  const href = `/app/todo/${encodedId}?from=notif#step-2`;
  expect(isSilencedTodoPush(s.db, s.team.id, href)).toBe(true);

  pushToUserSafely(s.db, s.vapidKeys, s.user.id, s.team.id, {
    title: 'Archived',
    body: 'Body',
    href,
    tag: `${s.user.id}:${record.id}:archived-query`,
  });
  expect(send).not.toHaveBeenCalled();
});

test('entityIdFromHref and active viewing suppression match todo links with query or hash', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Focused task',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  insertSubscription(s);
  const send = vi
    .spyOn(webpush, 'sendNotification')
    .mockResolvedValue({ statusCode: 201, body: '', headers: {} });

  const href = `/app/todo/${record.id}?from=push#latest`;
  expect(entityIdFromHref(href)).toBe(record.id);

  const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/presence`, {
    clientId: 'web-focused',
    kind: 'web',
    focused: true,
    activeThreadId: record.id,
    screenLocked: false,
    systemIdleSec: 0,
    canNotify: true,
    seq: 1,
  });
  expect(res.status).toBe(200);

  pushToUserSafely(s.db, s.vapidKeys, s.user.id, s.team.id, {
    title: 'Live event',
    body: 'Should suppress while viewing',
    href,
    tag: `${s.user.id}:${record.id}:viewing`,
  });
  expect(send).not.toHaveBeenCalled();
});

test('push subscription eviction above 20 uses deterministic (createdAt, rowid) tie-breaking', async () => {
  const s = bootServer();
  const fixedNow = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

  const firstInsertedHighId = 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz';
  const secondInsertedLowId = '00000000-0000-0000-0000-000000000001';
  s.db
    .insert(pushSubscription)
    .values([
      {
        id: firstInsertedHighId,
        userId: s.user.id,
        teamId: s.team.id,
        endpoint: 'https://push.example/evict-first-z',
        p256dh: 'k1',
        auth: 'a1',
        createdAt: fixedNow,
      },
      {
        id: secondInsertedLowId,
        userId: s.user.id,
        teamId: s.team.id,
        endpoint: 'https://push.example/keep-second-0',
        p256dh: 'k0',
        auth: 'a0',
        createdAt: fixedNow,
      },
    ])
    .run();

  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const validKeys = {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };

  for (let i = 0; i < 19; i++) {
    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/push/subscriptions`, {
      endpoint: `https://fcm.googleapis.com/fcm/send/batch-${i}`,
      keys: validKeys,
    });
    expect(res.status).toBe(201);
  }

  const remaining = s.db
    .select({ id: pushSubscription.id, endpoint: pushSubscription.endpoint })
    .from(pushSubscription)
    .all();
  expect(remaining).toHaveLength(20);
  expect(remaining.some((r) => r.endpoint === 'https://push.example/evict-first-z')).toBe(false);
  expect(remaining.some((r) => r.endpoint === 'https://push.example/keep-second-0')).toBe(true);
});
