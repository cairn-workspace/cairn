import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createServer, type Server } from 'node:https';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import * as webpush from 'web-push';

vi.mock('web-push', { spy: true });

import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  build as buildTable,
  chief as chiefTable,
  chiefThread,
  pushSubscription,
  todo as todoTable,
} from '../src/db/schema.js';
import {
  buildPushPayload,
  loadOrCreateVapidKeys,
  sendPushToUser,
} from '../src/integrations/notifications/push.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import { setTodoPhase } from '../src/services/tasks/todos.js';
import { loadConfig } from '../src/system/config.js';
import { bootServer, postProject, req } from './helpers.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const TEST_PUSH_HOSTS = new Set(['127.0.0.1', 'push.example']);

function makeKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
}

interface FakePush {
  requests: { method: string; path: string; authorization: string | null }[];
  endpoint(path: string): string;
  status(path: string, status: number): void;
  stall(path: string): void;
  close(): void;
}

export function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('no address'));
        return;
      }
      resolve(`https://127.0.0.1:${addr.port}`);
    });
  });
}

async function fakePushServer(): Promise<FakePush> {
  const dir = makeTestTempDir('cairn-push-cert-');
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
  const requests: FakePush['requests'] = [];
  const statuses = new Map<string, number>();
  const stalled = new Set<string>();
  const server: Server = createServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    (req, res) => {
      const path = req.url ?? '/';
      requests.push({
        method: req.method ?? 'POST',
        path,
        authorization: (req.headers.authorization as string | undefined) ?? null,
      });
      req.resume();
      if (stalled.has(path)) return;
      req.on('end', () => {
        res.writeHead(statuses.get(path) ?? 201);
        res.end();
      });
    },
  );
  const base = await listen(server);
  return {
    requests,
    endpoint: (path) => `${base}${path}`,
    status: (path, status) => {
      statuses.set(path, status);
    },
    stall: (path) => {
      stalled.add(path);
    },
    close: () => {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function subscribe(s: ReturnType<typeof bootServer>, endpoint: string) {
  const keys = makeKeys();
  s.db
    .insert(pushSubscription)
    .values({
      id: `sub-${randomBytes(8).toString('hex')}`,
      userId: s.user.id,
      teamId: s.team.id,
      endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      createdAt: Date.now(),
    })
    .run();
}

async function makeTodo(s: ReturnType<typeof bootServer>) {
  const projectId = await postProject(s.app, 'demo');
  const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: '写周报',
    spec: '',
  });
  if (res.status !== 201) throw new Error(`todo: ${res.status}`);
  return (await res.json()) as { id: string };
}

function subRows(s: ReturnType<typeof bootServer>) {
  return s.db.select().from(pushSubscription).all();
}

function insertChiefThread(s: ReturnType<typeof bootServer>, threadId: string): void {
  const now = Date.now();
  s.db
    .insert(chiefTable)
    .values({
      id: `chief-${s.user.id}-${s.team.id}`,
      userId: s.user.id,
      teamId: s.team.id,
      lastTurnAt: null,
      createdAt: now,
    })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: `chief-${s.user.id}-${s.team.id}`,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'test',
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
      sessionId: 'session-test',
      sessionOpenedAt: now,
    })
    .run();
}

describe('VAPID keys and subscription routes', () => {
  test('rejects symlinked key parents and files', () => {
    const dir = makeTestTempDir('cairn-vapid-');
    const targetDir = join(dir, 'target');
    const parentLink = join(dir, 'parent-link');
    const fileLink = join(dir, 'file-link');
    mkdirSync(targetDir);
    symlinkSync(targetDir, parentLink);
    symlinkSync(join(dir, 'target.json'), fileLink);
    expect(() => loadOrCreateVapidKeys(join(parentLink, 'vapid.json'))).toThrow();
    expect(() => loadOrCreateVapidKeys(fileLink)).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  test('repairs existing key and directory permissions', () => {
    const dir = makeTestTempDir('cairn-vapid-');
    const keysPath = join(dir, 'nested', 'vapid.json');
    try {
      const first = loadOrCreateVapidKeys(keysPath);
      chmodSync(dirname(keysPath), 0o755);
      chmodSync(keysPath, 0o644);
      const second = loadOrCreateVapidKeys(keysPath);
      expect(second.publicKey).toBe(first.publicKey);
      expect(statSync(dirname(keysPath)).mode & 0o777).toBe(0o700);
      expect(statSync(keysPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('retired web push key and subscription routes return 404', async () => {
    const s = bootServer();
    try {
      expect((await req(s.app, 'GET', `/api/teams/${s.team.id}/push/key`)).status).toBe(404);
      expect(
        (
          await req(s.app, 'POST', `/api/teams/${s.team.id}/push/subscriptions`, {
            endpoint: 'https://fcm.googleapis.com/fcm/send/demo',
            keys: makeKeys(),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await req(s.app, 'DELETE', `/api/teams/${s.team.id}/push/subscriptions`, {
            endpoint: 'https://fcm.googleapis.com/fcm/send/demo',
          })
        ).status,
      ).toBe(404);
    } finally {
      s.dispose();
    }
  });

  test('requires a bearer token on APNs push device routes when token authentication is enabled', async () => {
    const s = bootServer({ authToken: 'sekrit' });
    const teamId = s.team.id;
    const token = 'a'.repeat(64);
    const bodies: [string, string, unknown][] = [
      [
        'POST',
        `/api/teams/${teamId}/push/apns/devices`,
        { deviceToken: token, environment: 'production' },
      ],
      [
        'DELETE',
        `/api/teams/${teamId}/push/apns/devices`,
        { deviceToken: token, environment: 'production' },
      ],
    ];
    for (const [method, path, body] of bodies) {
      const denied = await req(s.app, method, path, body);
      expect(denied.status, `${method} ${path} without token`).toBe(401);
      const ok = await s.app.request(path, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sekrit',
        },
        body: JSON.stringify(body),
      });
      expect(ok.status, `${method} ${path} with token`).not.toBe(401);
    }
    s.dispose();
  });
});

describe('subscription authorization boundaries', () => {
  test.each(['owner', 'team'])(
    'rejects cross-%s endpoint takeover and deletion',
    async (boundary) => {
      const s = bootServer();
      try {
        const deviceToken = 'b'.repeat(64);
        const endpoint = `apns://production/${deviceToken}`;
        const original = {
          id: 'protected-subscription',
          userId: boundary === 'owner' ? 'another-user' : s.user.id,
          teamId: boundary === 'team' ? 'another-team' : s.team.id,
          endpoint,
          p256dh: 'apns',
          auth: 'production',
          pairedDeviceId: null,
          createdAt: 1,
        };
        s.db.insert(pushSubscription).values(original).run();
        const takeover = await req(s.app, 'POST', `/api/teams/${s.team.id}/push/apns/devices`, {
          deviceToken,
          environment: 'production',
        });
        expect(takeover.status).toBe(409);
        expect(subRows(s)).toEqual([original]);
        const deletion = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/push/apns/devices`, {
          deviceToken,
          environment: 'production',
        });
        expect(deletion.status).toBe(204);
        expect(subRows(s)).toEqual([original]);
        const foreignRoute = await req(
          s.app,
          'DELETE',
          '/api/teams/another-team/push/apns/devices',
          { deviceToken, environment: 'production' },
        );
        expect(foreignRoute.status).toBe(404);
        expect(subRows(s)).toEqual([original]);
      } finally {
        s.dispose();
      }
    },
  );

  test('delivers only to the requested owner and team', async () => {
    const fake = await fakePushServer();
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    try {
      subscribe(s, fake.endpoint('/own'));
      const foreignSubscriptions: Array<[string, string, string]> = [
        ['/other-team', s.user.id, 'another-team'],
        ['/other-owner', 'another-user', s.team.id],
      ];
      for (const [path, userId, teamId] of foreignSubscriptions) {
        const keys = makeKeys();
        s.db
          .insert(pushSubscription)
          .values({
            id: path,
            userId,
            teamId,
            endpoint: fake.endpoint(path),
            p256dh: keys.p256dh,
            auth: keys.auth,
            createdAt: 1,
          })
          .run();
      }
      if (s.vapidKeys === null) throw new Error('test VAPID keys missing');
      await sendPushToUser(s.db, s.vapidKeys, s.user.id, s.team.id, {
        title: 'Scoped',
        body: 'Private',
        href: '/app',
        tag: 'scoped',
      });
      expect(fake.requests.map((request) => request.path)).toEqual(['/own']);
      expect(subRows(s)).toHaveLength(3);
    } finally {
      fake.close();
      s.dispose();
    }
  });

  test('rejects request 31 within a minute and allows requests after the window expires', async () => {
    const s = bootServer();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      const body = { deviceToken: 'c'.repeat(64), environment: 'production' };
      for (let request = 1; request <= 30; request += 1) {
        const response = await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/push/apns/devices`,
          body,
        );
        expect(response.status, `request ${request}`).toBe(201);
      }
      const before = subRows(s);
      clock.mockReturnValue(1_800_000_059_999);
      const limited = await req(s.app, 'POST', `/api/teams/${s.team.id}/push/apns/devices`, body);
      expect(limited.status).toBe(429);
      expect(subRows(s)).toEqual(before);
      clock.mockReturnValue(1_800_000_060_000);
      const renewed = await req(s.app, 'POST', `/api/teams/${s.team.id}/push/apns/devices`, body);
      expect(renewed.status).toBe(201);
    } finally {
      clock.mockRestore();
      s.dispose();
    }
  });
});

describe('VAPID configuration', () => {
  test('loads the configured subject without changing the persisted key pair', () => {
    const dir = makeTestTempDir('cairn-vapid-');
    const keysPath = join(dir, 'vapid.json');
    try {
      const first = loadOrCreateVapidKeys(keysPath, 'https://example.com/push-contact');
      const second = loadOrCreateVapidKeys(keysPath, 'mailto:ops@example.com');
      expect(first.subject).toBe('https://example.com/push-contact');
      expect(second).toEqual({
        publicKey: first.publicKey,
        privateKey: first.privateKey,
        subject: 'mailto:ops@example.com',
        webOrigin: 'https://cairn.local',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('creates the key pair when the configured data directory is a symlink', () => {
    const dir = makeTestTempDir('cairn-vapid-home-');
    const realData = join(dir, 'fast-disk', 'server');
    const home = join(dir, 'home');
    mkdirSync(realData, { recursive: true });
    mkdirSync(home);
    symlinkSync(realData, join(home, 'server'));
    const previous = process.env.CAIRN_HOME;
    try {
      process.env.CAIRN_HOME = home;
      const config = loadConfig();
      expect(config.dataDir).toBe(realpathSync(realData));
      expect(config.dbPath).toBe(join(realpathSync(realData), 'server.db'));
      expect(() => loadOrCreateVapidKeys(config.vapidKeysPath)).not.toThrow();
      expect(existsSync(join(realData, 'vapid.json'))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.CAIRN_HOME;
      else process.env.CAIRN_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps the joined data directory when it does not exist yet', () => {
    const dir = makeTestTempDir('cairn-vapid-fresh-');
    const previous = process.env.CAIRN_HOME;
    try {
      process.env.CAIRN_HOME = dir;
      expect(loadConfig().dataDir).toBe(join(dir, 'server'));
    } finally {
      if (previous === undefined) delete process.env.CAIRN_HOME;
      else process.env.CAIRN_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('accepts only an HTTPS origin for push links and normalizes its trailing slash', () => {
    expect(loadConfig({ webOrigin: 'https://cairn.example/' }).webOrigin).toBe(
      'https://cairn.example',
    );
    for (const webOrigin of [
      'http://cairn.example',
      'https://user:secret@cairn.example',
      'https://cairn.example/path',
      'https://cairn.example/?x=1',
      'https://cairn.example/#fragment',
    ]) {
      expect(() => loadConfig({ webOrigin })).toThrow();
    }
  });

  test('accepts loopback HTTP origins so split-origin dev stacks mint usable links', () => {
    for (const webOrigin of [
      'http://127.0.0.1:5275',
      'http://localhost:5275',
      'http://[::1]:5275',
    ]) {
      expect(loadConfig({ webOrigin }).webOrigin).toBe(webOrigin);
    }
    for (const webOrigin of ['http://cairn.example', 'http://192.168.1.5:5275']) {
      expect(() => loadConfig({ webOrigin })).toThrow();
    }
  });

  test('reads the branded subject env and rejects an insecure subject URL', () => {
    const name = 'CAIRN_VAPID_SUBJECT';
    const previous = process.env[name];
    try {
      delete process.env[name];
      expect(loadConfig().vapidSubject).toBe('https://cairne.org');
      process.env[name] = 'https://example.com/push-contact';
      expect(loadConfig().vapidSubject).toBe('https://example.com/push-contact');
      expect(() => loadConfig({ vapidSubject: 'http://example.com/push-contact' })).toThrow();
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });
});

describe('push payload format', () => {
  test('limits the title while retaining the complete decision text', () => {
    const payload = JSON.parse(
      buildPushPayload('https://cairn.example', {
        title: 't'.repeat(300),
        body: 'b'.repeat(300),
        href: '/app/todo/todo-1',
        tag: 'user-1:todo-1',
      }),
    ) as { notification: { title: string; body: string } };
    expect(payload.notification.title).toHaveLength(200);
    expect(payload.notification.body).toHaveLength(300);
  });

  test('uses the declarative service worker payload and an absolute navigation URL', () => {
    const payload = JSON.parse(
      buildPushPayload('https://cairn.example', {
        title: '构建待审核',
        body: '#9 写周报',
        href: '/app/todo/todo-1',
        tag: 'user-1:todo-1',
      }),
    ) as Record<string, unknown>;
    expect(payload.web_push).toBe(8030);
    expect(payload.notification).toEqual({
      title: '构建待审核',
      body: '#9 写周报',
      navigate: 'https://cairn.example/app/todo/todo-1',
      icon: 'https://cairn.example/icon-192.png',
      tag: 'user-1:todo-1',
    });
  });
});

describe('subscription retention', () => {
  test('keeps at most 20 subscriptions per user and removes the oldest', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const s = bootServer();
    try {
      for (let i = 0; i < 21; i += 1) {
        const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/push/apns/devices`, {
          deviceToken: i.toString(16).padStart(64, '0'),
          environment: 'production',
        });
        expect(res.status).toBe(201);
      }
      expect(subRows(s)).toHaveLength(20);
      expect(subRows(s).some((row) => row.endpoint.endsWith('0'.repeat(64)))).toBe(false);
    } finally {
      nowSpy.mockRestore();
      s.dispose();
    }
  });
});

describe('delivery: only decisions push immediately', () => {
  test('approval-needed chief question sends exactly one push whose body carries the question and every option', async () => {
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    const send = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({
      statusCode: 201,
      body: '',
      headers: {},
    });
    try {
      subscribe(s, 'https://push.example/q');
      insertChiefThread(s, 'chief-thread-1');
      const questions = [
        {
          header: '选择方案',
          question: `${'Decision context. '.repeat(20)}Choose A or B?`,
          options: [{ label: '方案 A' }, { label: '方案 B' }],
        },
      ];
      createOrGetQuestion(
        { db: s.db, hub: s.hub, user: s.user, vapidKeys: s.vapidKeys },
        { threadId: 'chief-thread-1', requestId: 'ask-q1', questions, askedFor: [] },
      );
      expect(send).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(String(send.mock.calls[0]?.[1] ?? '{}')) as {
        notification: { title: string; body: string; navigate: string };
      };
      expect(payload.notification.body).toContain(questions[0]?.question);
      expect(payload.notification.body).toContain('方案 A');
      expect(payload.notification.body).toContain('方案 B');
      expect(payload.notification.navigate).toBe('cairn://chief/chief-thread-1');
      const again = createOrGetQuestion(
        { db: s.db, hub: s.hub, user: s.user, vapidKeys: s.vapidKeys },
        { threadId: 'chief-thread-1', requestId: 'ask-q1', questions, askedFor: [] },
      );
      expect(again.created).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      s.dispose();
    }
  });

  test('no vapid keys: chief question still records the notification but never pushes', async () => {
    const s = bootServer({ vapidKeys: null });
    const send = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({
      statusCode: 201,
      body: '',
      headers: {},
    });
    try {
      insertChiefThread(s, 'chief-thread-2');
      createOrGetQuestion(
        { db: s.db, hub: s.hub, user: s.user, vapidKeys: null },
        {
          threadId: 'chief-thread-2',
          requestId: 'ask-q2',
          questions: [{ header: 'h', question: 'q?', options: [] }],
          askedFor: [],
        },
      );
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      s.dispose();
    }
  });

  test('parallel delivery reaches a live endpoint while another is stalled', async () => {
    const fake = await fakePushServer();
    fake.stall('/stalled');
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    const vapid = s.vapidKeys;
    if (vapid === null) throw new Error('test VAPID keys missing');
    let delivery: ReturnType<typeof sendPushToUser> | undefined;
    try {
      subscribe(s, fake.endpoint('/stalled'));
      subscribe(s, fake.endpoint('/live'));
      delivery = sendPushToUser(s.db, vapid, s.user.id, s.team.id, {
        title: 'Title',
        body: 'Body',
        href: '/app',
        tag: 'tag',
      });
      await expect
        .poll(() => fake.requests.some((request) => request.path === '/live'), { timeout: 1500 })
        .toBe(true);
      expect(fake.requests.some((request) => request.path === '/stalled')).toBe(true);
    } finally {
      fake.close();
      await delivery;
      s.dispose();
    }
  });

  test('passes a socket timeout and message TTL to every request', async () => {
    const s = bootServer();
    const send = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({
      statusCode: 201,
      body: '',
      headers: {},
    });
    try {
      subscribe(s, 'https://fcm.googleapis.com/subscription');
      const vapid = s.vapidKeys;
      if (vapid === null) throw new Error('test VAPID keys missing');
      await sendPushToUser(s.db, vapid, s.user.id, s.team.id, {
        title: 'Title',
        body: 'Body',
        href: '/app',
        tag: 'tag',
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[2]).toMatchObject({ timeout: 10_000, TTL: 3_600 });
    } finally {
      send.mockRestore();
      s.dispose();
    }
  });
});

describe('phase pushes reach only needs-human events (#1784); 410 prunes', () => {
  test('PATCH todo phase to confirm pushes once to the person', async () => {
    const fake = await fakePushServer();
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    try {
      subscribe(s, fake.endpoint('/route'));
      const todo = await makeTodo(s);
      const response = await req(s.app, 'PATCH', `/api/todos/${todo.id}`, { phase: 'needs_input' });
      expect(response.status).toBe(200);
      await expect.poll(() => fake.requests.length, { timeout: 1500 }).toBe(1);
    } finally {
      fake.close();
      s.dispose();
    }
  });

  test('a user-started PR completion is fyi: no push', async () => {
    const fake = await fakePushServer();
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    try {
      const endpoint = fake.endpoint('/merged');
      const todo = await makeTodo(s);
      setTodoPhase(s.svc, todo.id, 'needs_input');
      setTodoPhase(s.svc, todo.id, 'building');
      const buildId = 'build-push-1';
      s.db
        .insert(buildTable)
        .values({
          id: buildId,
          todoId: todo.id,
          withPlan: false,
          triggerSource: 'user',
          createdAt: 0,
          prNumber: 42,
          prUrl: 'https://github.com/x/y/pull/42',
        })
        .run();
      setTodoPhase(s.svc, todo.id, 'done');
      subscribe(s, endpoint);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fake.requests).toHaveLength(0);
    } finally {
      fake.close();
      s.dispose();
    }
  });

  test('a first failure that will be retried sends nothing', async () => {
    const fake = await fakePushServer();
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    try {
      subscribe(s, fake.endpoint('/failed'));
      const todo = await makeTodo(s);
      s.db.update(todoTable).set({ phase: 'building' }).where(eq(todoTable.id, todo.id)).run();
      setTodoPhase(s.svc, todo.id, 'failed');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fake.requests).toHaveLength(0);
    } finally {
      fake.close();
      s.dispose();
    }
  });

  test('completed work without a PR is not pushed', async () => {
    const s = bootServer();
    const send = vi.spyOn(webpush, 'sendNotification');
    try {
      const todo = await makeTodo(s);
      setTodoPhase(s.svc, todo.id, 'needs_input');
      setTodoPhase(s.svc, todo.id, 'building');
      setTodoPhase(s.svc, todo.id, 'done');
      setTodoPhase(s.svc, todo.id, 'done');
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      s.dispose();
    }
  });

  test('prunes a 410 subscription while delivering to live subscriptions', async () => {
    const fake = await fakePushServer();
    const s = bootServer({ pushEndpointHosts: TEST_PUSH_HOSTS });
    try {
      const liveEndpoint = fake.endpoint('/live');
      const goneEndpoint = fake.endpoint('/gone');
      fake.status('/gone', 410);
      subscribe(s, liveEndpoint);
      subscribe(s, goneEndpoint);
      const vapid = s.vapidKeys;
      if (vapid === null) throw new Error('test VAPID keys missing');
      await sendPushToUser(s.db, vapid, s.user.id, s.team.id, {
        title: 't',
        body: 'b',
        href: '/app',
        tag: 'tag',
      });
      await expect
        .poll(() => subRows(s).some((r) => r.endpoint === goneEndpoint), { timeout: 3000 })
        .toBe(false);
      expect(subRows(s).some((r) => r.endpoint === liveEndpoint)).toBe(true);
    } finally {
      fake.close();
      s.dispose();
    }
  });

  test('sends nothing when VAPID is disabled', async () => {
    const s = bootServer({ vapidKeys: null });
    const todo = await makeTodo(s);
    const send = vi.spyOn(webpush, 'sendNotification');
    try {
      setTodoPhase(s.svc, todo.id, 'needs_input');
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
      s.dispose();
    }
  });
});
