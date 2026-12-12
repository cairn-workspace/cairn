import { describe, expect, test } from 'vitest';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const ETAG_RE = /^W\/"[0-9a-f]{40}"$/;
const BOGUS_TAG = '"0000000000000000000000000000000000000000"';

async function assertConditionalRoute(
  s: TestServer,
  path: string,
  mutate: () => Promise<void>,
  headers: Record<string, string> = {},
): Promise<void> {
  const first = await s.app.request(path, { headers });
  expect(first.status, `GET ${path} initial`).toBe(200);
  const etag = first.headers.get('etag');
  expect(etag, `ETag missing on GET ${path}`).toMatch(ETAG_RE);
  expect(first.headers.get('cache-control')).toContain('private');
  expect(first.headers.get('cache-control')).toContain('no-cache');

  const hit = await s.app.request(path, {
    headers: { ...headers, 'if-none-match': etag ?? '' },
  });
  expect(hit.status, `304 missing on GET ${path}`).toBe(304);
  expect(await hit.text()).toBe('');

  const miss = await s.app.request(path, {
    headers: { ...headers, 'if-none-match': BOGUS_TAG },
  });
  expect(miss.status, `bogus etag fallback on GET ${path}`).toBe(200);

  await mutate();
  const changed = await s.app.request(path, {
    headers: { ...headers, 'if-none-match': etag ?? '' },
  });
  expect(changed.status, `stale etag invalidation on GET ${path}`).toBe(200);
  expect(changed.headers.get('etag')).not.toBe(etag);
}

describe('bootstrap endpoint and ETag conditional requests', () => {
  test('GET /api/bootstrap enforces auth and returns complete workspace snapshot with conditional 304', async () => {
    const authToken = 'owner-secret-token';
    const authed = bootServer({ authToken });
    const unauthedRes = await authed.app.request('/api/bootstrap');
    expect(unauthedRes.status).toBe(401);

    const s = bootServer();
    const projectId = await postProject(s.app, 'Bootstrap Alpha');
    insertMachine(s, { name: 'runner-1' });

    const res = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    expect(res.status).toBe(200);
    const etag = res.headers.get('etag');
    expect(etag).toMatch(ETAG_RE);

    const payload = (await res.json()) as {
      user: { id: string; displayName: string };
      teams: { id: string }[];
      teamId: string;
      projects: { id: string; name: string }[];
      todos: unknown[];
      archivedTodos: unknown[];
      tasks: { entries: unknown[] };
      chief: { chief: unknown };
      chiefThreads: unknown[];
      machines: { name: string }[];
      providers: { providers: unknown[] };
      modelSources: { sources: unknown[] };
      modelRouting: { connections: unknown[] };
      routingSettings: { rules: unknown[] };
      topModels: { models: unknown[] | null; updatedAt: number | null };
      skills: unknown[];
      claudeSubscriptions: unknown[];
      devinSubscriptions: unknown[];
      antigravitySubscriptions: unknown[];
      prs: unknown[];
      notifications: { unreadThreadIds: string[] };
      imPairingRequests: unknown[];
    };

    expect(payload.user.id).toBe(s.user.id);
    expect(payload.teamId).toBe(s.team.id);
    expect(payload.teams.map((t) => t.id)).toContain(s.team.id);
    expect(payload.projects.map((p) => p.id)).toContain(projectId);
    expect(payload.machines.map((m) => m.name)).toContain('runner-1');
    expect(Array.isArray(payload.todos)).toBe(true);
    expect(Array.isArray(payload.archivedTodos)).toBe(true);
    expect(Array.isArray(payload.tasks.entries)).toBe(true);
    expect(payload.chief.chief).toBeTruthy();
    expect(Array.isArray(payload.chiefThreads)).toBe(true);
    expect(Array.isArray(payload.providers.providers)).toBe(true);
    expect(Array.isArray(payload.modelSources.sources)).toBe(true);
    expect(Array.isArray(payload.modelRouting.connections)).toBe(true);
    expect(Array.isArray(payload.routingSettings.rules)).toBe(true);
    expect('models' in payload.topModels).toBe(true);
    expect(Array.isArray(payload.skills)).toBe(true);
    expect(Array.isArray(payload.claudeSubscriptions)).toBe(true);
    expect(Array.isArray(payload.devinSubscriptions)).toBe(true);
    expect(Array.isArray(payload.antigravitySubscriptions)).toBe(true);
    expect(Array.isArray(payload.prs)).toBe(true);
    expect(Array.isArray(payload.notifications.unreadThreadIds)).toBe(true);
    expect(Array.isArray(payload.imPairingRequests)).toBe(true);
    expect('backupHealth' in payload).toBe(false);

    const backupRes = await s.app.request('/api/server/backup');
    expect(backupRes.status).toBe(404);

    const hit = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(hit.status).toBe(304);

    const createdTodo = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Bootstrap Cache Bust Check',
      spec: 'Ensure mutating a todo invalidates bootstrap ETag',
    });
    expect(createdTodo.status).toBe(201);

    const refreshed = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get('etag')).not.toBe(etag);
  });

  test('high-frequency read endpoints return ETags and 304 Not Modified when unchanged', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'ETag Project');
    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Initial Todo',
      spec: 'Spec text',
    });
    expect(todoRes.status).toBe(201);
    const todo = (await todoRes.json()) as { id: string };

    await assertConditionalRoute(
      s,
      `/api/projects?teamId=${s.team.id}&includeArchived=1`,
      async () => {
        await postProject(s.app, 'ETag Project Two');
      },
    );

    await assertConditionalRoute(s, `/api/todos/${todo.id}`, async () => {
      const patch = await req(s.app, 'PATCH', `/api/todos/${todo.id}`, { title: 'Updated Todo' });
      expect(patch.status).toBe(200);
    });

    for (const staticPath of [
      '/api/teams',
      `/api/skills?teamId=${s.team.id}`,
      `/api/teams/${s.team.id}/chief`,
      `/api/teams/${s.team.id}/model-sources`,
      `/api/teams/${s.team.id}/routing-settings`,
      `/api/teams/${s.team.id}/top-models`,
      `/api/teams/${s.team.id}/usage/daily?days=30&tz=UTC`,
      `/api/teams/${s.team.id}/usage/conversations`,
    ]) {
      const res1 = await s.app.request(staticPath);
      expect(res1.status, staticPath).toBe(200);
      const tag = res1.headers.get('etag');
      expect(tag, `Missing ETag on ${staticPath}`).toMatch(ETAG_RE);
      const res304 = await s.app.request(staticPath, {
        headers: { 'if-none-match': tag ?? '' },
      });
      expect(res304.status, `Expected 304 on ${staticPath}`).toBe(304);
    }

    await assertConditionalRoute(s, `/api/teams/${s.team.id}/providers`, async () => {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
        providerId: 'anthropic',
        label: 'Anthropic Key',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        apiKey: 'sk-ant-test-12345',
      });
      expect(res.status).toBe(201);
    });
  });
});
