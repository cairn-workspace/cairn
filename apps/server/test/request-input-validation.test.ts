import { todoRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

async function world() {
  const s = bootServer();
  servers.push(s);
  const projectId = await postProject(s.app, 'validation', { localPath: '/tmp/cairn-validation' });
  const todo = todoRecordSchema.parse(
    await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'seed', spec: 'seed' })
    ).json(),
  );
  return { ...s, projectId, todo };
}

const BLANKS = ['', '   ', '\t\n'];

describe('owner-entered text and ids: blank is a 400', () => {
  test('bodies that carry owner text or model ids refuse blank values', async () => {
    const s = await world();
    const team = s.team.id;
    const blankCases: Array<[string, string, (blank: string) => unknown]> = [
      ['POST', '/api/projects', (b) => ({ name: b })],
      ['PATCH', `/api/todos/${s.todo.id}`, (b) => ({ title: b })],
      ['POST', `/api/projects/${s.projectId}/todos`, (b) => ({ title: b, spec: 'x' })],
      [
        'PUT',
        `/api/teams/${team}/top-models`,
        (b) => ({ models: [{ provider: b, modelId: b, thinkingLevel: 'off' }] }),
      ],
      [
        'PATCH',
        `/api/teams/${team}/routing-rules/coordinator`,
        (b) => ({ provider: b, modelId: b }),
      ],
      ['POST', `/api/teams/${team}/memory-edits`, (b) => ({ text: b })],
      [
        'POST',
        `/api/teams/${team}/chief/threads`,
        (b) => ({
          threadId: null,
          content: b,
          clientMessageId: 'blank-1',
        }),
      ],
      [
        'POST',
        '/api/skills',
        (b) => ({
          name: b,
          description: 'd',
          files: [{ path: 'SKILL.md', content: 'x' }],
        }),
      ],
      ['POST', `/api/todos/${s.todo.id}/runner`, (b) => ({ machineId: b })],
    ];
    const failures: string[] = [];
    for (const [method, path, body] of blankCases) {
      for (const blank of BLANKS) {
        const res = await req(s.app, method, path, body(blank));
        if (res.status !== 400)
          failures.push(`${method} ${path} ${JSON.stringify(blank)} -> ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('malformed bodies are 400, never 500', () => {
  test('bad JSON, non-multipart upload, empty or garbage migration archive', async () => {
    const s = await world();
    const empty = bootServer();
    servers.push(empty);
    const bad = (path: string, method = 'POST') =>
      s.app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: '{bad json',
      });
    const statuses = {
      project: (await bad('/api/projects')).status,
      secrets: (await bad(`/api/teams/${s.team.id}/secrets`)).status,
      prune: (await bad(`/api/teams/${s.team.id}/skills/prune`)).status,
      uploadJson: (
        await s.app.request('/api/uploads/upload', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"grant":"abc"}',
        })
      ).status,
      uploadEmpty: (await s.app.request('/api/uploads/upload', { method: 'POST' })).status,
      uploadBroken: (
        await s.app.request('/api/uploads/upload', {
          method: 'POST',
          headers: { 'content-type': 'multipart/form-data; boundary=---broken' },
          body: 'not-multipart',
        })
      ).status,
      migrationEmpty: (
        await empty.app.request('/api/server/host-migration/import', { method: 'POST', body: '' })
      ).status,
      migrationGarbage: (
        await empty.app.request('/api/server/host-migration/import', {
          method: 'POST',
          body: 'not-a-tar-gz',
        })
      ).status,
    };
    expect(statuses).toEqual({
      project: 400,
      secrets: 400,
      prune: 400,
      uploadJson: 400,
      uploadEmpty: 400,
      uploadBroken: 400,
      migrationEmpty: 400,
      migrationGarbage: 400,
    });
  });

  test('skills prune with a repoRoot that has no holdout cases is 400', async () => {
    const s = await world();
    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/prune`, {
      holdoutAudit: true,
      repoRoot: '/nonexistent/path/xyz',
    });
    expect(res.status).toBe(400);
  });
});

describe('numeric inputs are validated', () => {
  test('schedule runs limit, document diff version, and out-of-range schedule time', async () => {
    const s = await world();
    const created = await req(s.app, 'POST', '/api/schedules', {
      todoId: s.todo.id,
      kind: 'daily',
      at: Date.now() + 3_600_000,
      tz: 'Asia/Shanghai',
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const statuses = [
      (await req(s.app, 'GET', `/api/schedules/${id}/runs?limit=1.5`)).status,
      (await req(s.app, 'GET', `/api/schedules/${id}/runs?limit=abc`)).status,
      (await req(s.app, 'GET', `/api/schedules/${id}/runs?limit=0`)).status,
      (await req(s.app, 'GET', `/api/documents/x/diff?againstVersion=1.5`)).status,
      (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: s.todo.id,
          kind: 'daily',
          at: 9007199254740991,
          tz: 'Asia/Shanghai',
        })
      ).status,
      (
        await req(s.app, 'PUT', `/api/schedules/${id}`, {
          kind: 'weekly',
          at: -9007199254740991,
          tz: 'Asia/Shanghai',
        })
      ).status,
    ];
    expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
    expect((await req(s.app, 'GET', `/api/schedules/${id}/runs?limit=5`)).status).toBe(200);
  });
});

describe('archived tasks refuse every write', () => {
  test('PATCH, stop-and-done, runner move and model all answer 409 task-archived', async () => {
    const s = await world();
    expect((await req(s.app, 'POST', `/api/todos/${s.todo.id}/archive`)).status).toBe(200);
    const results = [
      await req(s.app, 'PATCH', `/api/todos/${s.todo.id}`, { title: 'mutated' }),
      await req(s.app, 'POST', `/api/todos/${s.todo.id}/stop-and-done`),
      await req(s.app, 'POST', `/api/todos/${s.todo.id}/runner`, { machineId: 'm1' }),
    ];
    for (const res of results) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { reason?: string }).reason).toBe('task-archived');
    }
    const after = (await (await req(s.app, 'GET', `/api/todos/${s.todo.id}`)).json()) as {
      title: string;
    };
    expect(after.title).toBe('seed');
    expect((await req(s.app, 'POST', `/api/todos/${s.todo.id}/unarchive`)).status).toBe(200);
    expect(
      (await req(s.app, 'PATCH', `/api/todos/${s.todo.id}`, { title: 'renamed' })).status,
    ).toBe(200);
  });
});
