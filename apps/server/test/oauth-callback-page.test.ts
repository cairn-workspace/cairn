import type { NotificationRecord } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { AppContext } from '../src/context.js';
import { pushDigestItem, todo } from '../src/db/schema.js';
import {
  notificationDeepLink,
  notificationDisplayText,
  notificationHref,
} from '../src/services/notifications/notification-router.js';
import {
  buildPushPayload,
  isSilencedTodoPush,
  retireTodoPushState,
} from '../src/services/notifications/push.js';
import { completeMcpOAuthRelay } from '../src/services/providers/oauth.js';
import { entityIdFromHref } from '../src/services/tasks/thread-presence.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { githubAuthFake } from './fakes/github-auth.js';
import { bootServer, postProject } from './helpers.js';

const CLIENT = { clientId: 'cid-test', clientSecret: 'cs-test' };
const ORIGIN = 'http://localhost:8787';
const OCTO = { id: 1, login: 'octocat', name: null };

function bootGithub() {
  const gh = githubAuthFake({ user: OCTO });
  const s = bootServer({
    oauthClient: CLIENT,
    oauthFetch: gh.fetch as AppContext['oauthFetch'],
    githubFetch: gh.fetch,
  });
  return { s, gh };
}

async function authorizeGithub(s: ReturnType<typeof bootServer>) {
  const res = await s.app.request(`/api/teams/${s.team.id}/github/oauth/authorize`, {
    method: 'POST',
    headers: { origin: ORIGIN },
  });
  const body = (await res.json()) as { authorizationUrl: string };
  const url = new URL(body.authorizationUrl);
  return url.searchParams.get('state') ?? '';
}

describe('GET /api/oauth/callback minimal HTML completion page', () => {
  test('renders 200 escaped HTML completion page on GitHub OAuth success instead of 302 web redirect', async () => {
    const { s, gh } = bootGithub();
    try {
      const state = await authorizeGithub(s);
      const code = gh.issueAuthCode(undefined, { scope: 'read:user,repo' });
      const res = await s.app.request(
        `/api/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { redirect: 'manual' },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-cairn-oauth-status')).toBe('connected');
      expect(res.headers.get('x-cairn-oauth-kind')).toBe('github-connection');
      const html = await res.text();
      expect(html).toContain('<!doctype html>');
      expect(html).toContain('data-oauth-status="connected"');
      expect(html).toContain('cairn://');
      expect(html).not.toContain(code);
      const grant = [...gh.grants.keys()].at(-1);
      expect(html).not.toContain(String(grant));
    } finally {
      s.dispose();
    }
  });

  test('renders 400 HTML completion page on unregistered state with clear reason', async () => {
    const { s } = bootGithub();
    try {
      const res = await s.app.request('/api/oauth/callback?code=c1&state=bogus', {
        redirect: 'manual',
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('x-cairn-oauth-status')).toBe('error');
      expect(res.headers.get('x-cairn-oauth-reason')).toBe('state');
      const html = await res.text();
      expect(html).toContain('data-oauth-status="error"');
      expect(html).toContain('data-oauth-reason="state"');
      expect(html.toLowerCase()).toContain('expired');
    } finally {
      s.dispose();
    }
  });

  test('never reflects raw untrusted error or error_description HTML on denied callback', async () => {
    const { s } = bootGithub();
    try {
      const state = await authorizeGithub(s);
      const xssError = '<script>alert("xss")</script>';
      const xssDesc = '<img src=x onerror=alert(1)>';
      const res = await s.app.request(
        `/api/oauth/callback?${new URLSearchParams({
          error: xssError,
          error_description: xssDesc,
          state,
        })}`,
        { redirect: 'manual' },
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('x-cairn-oauth-status')).toBe('error');
      expect(res.headers.get('x-cairn-oauth-reason')).toBe('denied');
      const html = await res.text();
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img ');
      expect(html).toContain('&lt;script&gt;');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    } finally {
      s.dispose();
    }
  });

  test('completeMcpOAuthRelay parses HTML completion headers from loopback replay', async () => {
    const { s } = bootGithub();
    try {
      const relayFlows = new Map();
      const states = new Map();
      const fakeFetch: typeof fetch = Object.assign(
        async () =>
          new Response('<!doctype html><html><body>ok</body></html>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'x-cairn-oauth-status': 'connected',
              'x-cairn-oauth-connector': 'conn-42',
            },
          }),
        { preconnect: () => {} },
      );
      const flowId = 'relay-test-1';
      relayFlows.set(flowId, {
        flowId,
        teamId: s.team.id,
        callerKey: 'caller-1',
        state: 'st-relay-1',
        loopbackCallbackUrl: `${ORIGIN}/api/oauth/callback`,
        port: 8787,
        path: '/api/oauth/callback',
        authorizationUrl: 'https://auth.example.test/authorize',
        expiresAt: Date.now() + 60_000,
        completed: false,
        result: null,
      });
      const result = await completeMcpOAuthRelay(
        {
          db: s.db,
          box: s.secretBox,
          states,
          relayFlows,
          oauthRelayFetch: fakeFetch,
          fetch: fakeFetch,
          client: CLIENT,
          mcp: {
            db: s.db,
            box: s.secretBox,
            fetch: fakeFetch,
            oauthFetch: fakeFetch,
            oauthState: s.mcpOAuthState,
          },
        },
        { teamId: s.team.id, callerKey: 'caller-1', flowId, query: 'code=abc&state=st-relay-1' },
      );
      expect(result).toEqual({ status: 'connected', connectorId: 'conn-42' });
    } finally {
      s.dispose();
    }
  });
});

describe('notification-router cairn:// deep-link contract', () => {
  const baseRecord = (entityId: string, type: NotificationRecord['type']): NotificationRecord => ({
    id: `u1:${entityId}`,
    teamId: 'team-1',
    userId: 'u1',
    entityId,
    entityRef: { title: 'Quarterly Review', projectId: null, seqNum: null },
    agent: { name: 'Coordinator', avatarUrl: null },
    type,
    snippet: 'Ready for review',
    notice: null,
    readAt: null,
    createdAt: 1_700_000_000_000,
    channels: ['in_app'],
  });

  test('defaults notificationHref to cairn:// deep links while preserving explicit web target', () => {
    expect(notificationHref('chief-019abc')).toBe('cairn://chief/chief-019abc');
    expect(notificationHref('todo-42')).toBe('cairn://todo/todo-42');
    expect(notificationHref('chief-019abc', 'web')).toBe('/app?chief=chief-019abc');
    expect(notificationHref('todo-42', 'web')).toBe('/app/todo/todo-42');
    expect(notificationDeepLink('chief-019abc')).toBe('cairn://chief/chief-019abc');
    expect(notificationDeepLink('todo-42')).toBe('cairn://todo/todo-42');
    expect(notificationHref('chief-019abc', 'native')).toBe('cairn://chief/chief-019abc');
    expect(notificationHref('todo-42', 'native')).toBe('cairn://todo/todo-42');
    expect(notificationDeepLink('chief-a/b?c&d=1')).toBe('cairn://chief/chief-a%2Fb%3Fc%26d%3D1');
  });

  test('notificationDisplayText defaults href to cairn:// deep links and supports explicit web target', () => {
    const chief = baseRecord('chief-thread-9', 'chief_message');
    const defaultDisplay = notificationDisplayText(chief, 'en');
    expect(defaultDisplay.href).toBe('cairn://chief/chief-thread-9');
    expect(defaultDisplay.deepLink).toBe('cairn://chief/chief-thread-9');

    const webDisplay = notificationDisplayText(chief, 'en', { target: 'web' });
    expect(webDisplay.href).toBe('/app?chief=chief-thread-9');
    expect(webDisplay.deepLink).toBe('cairn://chief/chief-thread-9');

    const task = baseRecord('todo-99', 'todo_done');
    const defaultTask = notificationDisplayText(task, 'en');
    expect(defaultTask.href).toBe('cairn://todo/todo-99');
    expect(defaultTask.deepLink).toBe('cairn://todo/todo-99');
  });

  test('publishes oauth_callback realtime events and includes sanitized error detail in cairn:// link', async () => {
    const { s, gh } = bootGithub();
    const received: object[] = [];
    const unsub = s.hub.subscribe(s.team.id, {
      send: async (payload: object) => {
        received.push(payload);
      },
    });
    try {
      const okState = await authorizeGithub(s);
      const code = gh.issueAuthCode(undefined, { scope: 'read:user,repo' });
      const okRes = await s.app.request(
        `/api/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(okState)}`,
        { redirect: 'manual' },
      );
      expect(okRes.status).toBe(200);

      const errState = await authorizeGithub(s);
      const errRes = await s.app.request(
        `/api/oauth/callback?error=access_denied&error_description=${encodeURIComponent('User denied org access')}&state=${encodeURIComponent(errState)}`,
        { redirect: 'manual' },
      );
      expect(errRes.status).toBe(400);
      const errHtml = await errRes.text();
      expect(errHtml).toContain('detail=access_denied%3A+User+denied+org+access');

      expect(received).toContainEqual({
        type: 'oauth_callback',
        status: 'connected',
        kind: 'github-connection',
      });
      expect(received).toContainEqual({
        type: 'oauth_callback',
        status: 'error',
        kind: 'github-connection',
        reason: 'denied',
        detail: 'access_denied: User denied org access',
      });
    } finally {
      unsub();
      s.dispose();
    }
  });

  test('push payload, silencing, digest retirement, and presence handle cairn:// deep links', async () => {
    const raw = buildPushPayload('https://cairn.example', {
      title: 'Done',
      body: 'Task finished',
      href: 'cairn://todo/todo-42',
      tag: 'u1:todo-42',
    });
    const parsed = JSON.parse(raw) as { notification: { navigate: string } };
    expect(parsed.notification.navigate).toBe('cairn://todo/todo-42');

    expect(entityIdFromHref('cairn://todo/todo-42')).toBe('todo-42');
    expect(entityIdFromHref('cairn://chief/chief-99')).toBe('chief-99');
    expect(entityIdFromHref('cairn://coordinator/coord-7')).toBe('coord-7');

    const { s } = bootGithub();
    try {
      const now = Date.now();
      const projectId = await postProject(s.app);
      const record = createTodo(s.svc, {
        teamId: s.team.id,
        projectId,
        title: 'Archived task',
        spec: '',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db.update(todo).set({ archivedAt: now }).where(eq(todo.id, record.id)).run();
      const nativeHref = `cairn://todo/${record.id}`;
      expect(isSilencedTodoPush(s.db, s.team.id, nativeHref)).toBe(true);

      s.db
        .insert(pushDigestItem)
        .values({
          id: 'dig-dl-1',
          userId: s.user.id,
          teamId: s.team.id,
          title: 'Archived task',
          body: 'Done',
          href: nativeHref,
          createdAt: now,
        })
        .run();
      retireTodoPushState(s.db, s.team.id, [record.id]);
      expect(s.db.select().from(pushDigestItem).all()).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });
});
