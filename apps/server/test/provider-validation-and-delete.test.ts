import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { project as projectTable, routingRule, team as teamTable } from '../src/db/schema.js';
import { createProvider } from '../src/services/providers/providers.js';
import { readTopModels, writeTopModels } from '../src/services/providers/top-models.js';
import { bootServer, postProject, req, seedRoute, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

function world(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

function addProvider(s: TestServer, providerId: string): string {
  return createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      body: {
        providerId,
        label: providerId,
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
        apiKey: `${providerId}-key`,
        models: [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini' }],
      },
      createdBy: s.user.id,
    },
  ).id;
}

describe('provider input validation', () => {
  test('POST rejects invalid baseUrl and blank providerId or label', async () => {
    const s = world();
    const invalidBodies = [
      { providerId: 'bad-1', label: 'Bad', baseUrl: 'not-a-url', api: 'openai-completions' },
      {
        providerId: 'bad-2',
        label: 'Bad',
        baseUrl: 'ftp://example.com/v1',
        api: 'openai-completions',
      },
      {
        providerId: 'bad-3',
        label: 'Bad',
        baseUrl: 'javascript:alert(1)',
        api: 'openai-completions',
      },
      {
        providerId: 'bad-4',
        label: 'Bad',
        baseUrl: 'https://{account}.example.com/v1',
        api: 'openai-completions',
      },
      { providerId: 'bad-5', label: 'Bad', baseUrl: '   ', api: 'openai-completions' },
      {
        providerId: '   ',
        label: 'Bad',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
      {
        providerId: 'bad-6',
        label: '   ',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
      {
        providerId: 'bad-7',
        label: 'Bad',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
        models: [{ id: '', name: '' }],
      },
      {
        providerId: 'bad-8',
        label: 'Bad',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
        models: [{ id: '   ', name: '   ' }],
      },
      {
        providerId: 'bad-9',
        label: 'Bad',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
        models: [{ id: 'gpt-4o-mini', name: '   ' }],
      },
      {
        providerId: 'bad-10',
        label: 'Bad',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
        models: [{ id: '   ', name: 'GPT-4o mini' }],
      },
    ];
    for (const body of invalidBodies) {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const valid = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: '  good-relay  ',
      label: '  Good Relay  ',
      baseUrl: '  https://relay.example.com/v1  ',
      api: 'openai-completions',
      models: [{ id: '  gpt-4o-mini  ', name: '  GPT-4o mini  ' }],
    });
    expect(valid.status).toBe(201);
    const created = (await valid.json()) as {
      providerId: string;
      label: string;
      baseUrl: string;
      models: Array<{ id: string; name: string }>;
    };
    expect(created.providerId).toBe('good-relay');
    expect(created.label).toBe('Good Relay');
    expect(created.baseUrl).toBe('https://relay.example.com/v1');
    expect(created.models).toEqual([{ id: 'gpt-4o-mini', name: 'GPT-4o mini' }]);
  });

  test('PATCH rejects invalid baseUrl and blank providerId or label', async () => {
    const s = world();
    const id = addProvider(s, 'patch-target');
    for (const patch of [
      { baseUrl: 'not-a-url' },
      { baseUrl: 'ftp://relay.example.com/v1' },
      { baseUrl: 'https://{tenant}.example.com/v1' },
      { providerId: '   ' },
      { label: '' },
      { models: [{ id: '', name: 'GPT-4o mini' }] },
      { models: [{ id: '   ', name: '   ' }] },
      { models: [{ id: 'gpt-4o-mini', name: '' }] },
      { models: [{ id: 'gpt-4o-mini', name: '   ' }] },
    ]) {
      const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/providers/${id}`, patch);
      expect(res.status, JSON.stringify(patch)).toBe(400);
    }
  });

  test('POST and PATCH reject oversized providerId, label, baseUrl, and apiKey', async () => {
    const s = world();
    const longBaseUrl = `https://relay.example.com/${'a'.repeat(2025)}`;
    const maxBaseUrl = `https://relay.example.com/${'a'.repeat(2022)}`;

    const oversizedPosts = [
      {
        providerId: 'p'.repeat(129),
        label: 'Valid',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
      {
        providerId: 'valid-id',
        label: 'l'.repeat(121),
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
      },
      {
        providerId: 'valid-id',
        label: 'Valid',
        baseUrl: longBaseUrl,
        api: 'openai-completions',
      },
      {
        providerId: 'valid-id',
        label: 'Valid',
        baseUrl: 'https://relay.example.com/v1',
        api: 'openai-completions',
        apiKey: 'k'.repeat(4097),
      },
    ];
    for (const body of oversizedPosts) {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, body);
      expect(res.status, JSON.stringify(Object.keys(body))).toBe(400);
    }

    const boundaryCreate = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'p'.repeat(128),
      label: 'l'.repeat(120),
      baseUrl: maxBaseUrl,
      api: 'openai-completions',
      apiKey: 'k'.repeat(4096),
      models: [{ id: 'gpt-4o-mini', name: 'gpt-4o-mini' }],
    });
    expect(boundaryCreate.status).toBe(201);

    const id = addProvider(s, 'patch-length-target');
    for (const patch of [
      { providerId: 'p'.repeat(129) },
      { label: 'l'.repeat(121) },
      { baseUrl: longBaseUrl },
      { apiKey: 'k'.repeat(4097) },
    ]) {
      const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/providers/${id}`, patch);
      expect(res.status, JSON.stringify(Object.keys(patch))).toBe(400);
    }

    const boundaryPatch = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/providers/${id}`, {
      providerId: 'q'.repeat(128),
      label: 'm'.repeat(120),
      baseUrl: maxBaseUrl,
      apiKey: 'k'.repeat(4096),
    });
    expect(boundaryPatch.status).toBe(200);
  });
});

describe('DELETE provider cleans up dangling references', () => {
  test('removes routing rules, top models, project coordinator overrides, and provider order entries', async () => {
    const s = world();
    const deletedId = addProvider(s, 'relay-gone');
    const keptId = addProvider(s, 'relay-kept');

    seedRoute(s, 'coordinator', { provider: 'relay-gone', modelId: 'gpt-4o-mini' });

    writeTopModels(s.db, s.team.id, [
      { provider: 'relay-gone', modelId: 'gpt-4o-mini', thinkingLevel: 'medium' },
      { provider: 'relay-kept', modelId: 'gpt-4o-mini', thinkingLevel: 'medium' },
    ]);
    expect(readTopModels(s.db, s.team.id).models).toHaveLength(2);

    const projGone = await postProject(s.app, 'proj-gone');
    const projKept = await postProject(s.app, 'proj-kept');
    s.db
      .update(projectTable)
      .set({
        modelOverrides: {
          coordinator: { provider: 'relay-gone', modelId: 'gpt-4o-mini', thinkingLevel: null },
        },
      })
      .where(eq(projectTable.id, projGone))
      .run();
    s.db
      .update(projectTable)
      .set({
        modelOverrides: {
          coordinator: { provider: 'relay-kept', modelId: 'gpt-4o-mini', thinkingLevel: null },
        },
      })
      .where(eq(projectTable.id, projKept))
      .run();

    const orderRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/provider-order`, {
      order: [`provider:${deletedId}`, `provider:${keptId}`],
    });
    expect(orderRes.status).toBe(200);

    const del = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/providers/${deletedId}`);
    expect(del.status).toBe(204);

    const rules = s.db.select().from(routingRule).where(eq(routingRule.teamId, s.team.id)).all();
    expect(rules).toEqual([]);

    expect(readTopModels(s.db, s.team.id).models).toEqual([
      { provider: 'relay-kept', modelId: 'gpt-4o-mini', thinkingLevel: 'medium' },
    ]);

    const goneOverrides = s.db
      .select({ modelOverrides: projectTable.modelOverrides })
      .from(projectTable)
      .where(eq(projectTable.id, projGone))
      .get()?.modelOverrides;
    expect(goneOverrides).toBeNull();

    const keptOverrides = s.db
      .select({ modelOverrides: projectTable.modelOverrides })
      .from(projectTable)
      .where(eq(projectTable.id, projKept))
      .get()?.modelOverrides;
    expect(keptOverrides).toEqual({
      coordinator: { provider: 'relay-kept', modelId: 'gpt-4o-mini', thinkingLevel: null },
    });

    const teamRow = s.db
      .select({ providerOrder: teamTable.providerOrder })
      .from(teamTable)
      .where(eq(teamTable.id, s.team.id))
      .get();
    expect(teamRow?.providerOrder).toEqual([`provider:${keptId}`]);
  });

  test('clears team_top_models row when the deleted provider held the only favorite model', async () => {
    const s = world();
    const deletedId = addProvider(s, 'relay-only');
    writeTopModels(s.db, s.team.id, [
      { provider: 'relay-only', modelId: 'gpt-4o-mini', thinkingLevel: 'medium' },
    ]);
    expect(readTopModels(s.db, s.team.id).models).toHaveLength(1);

    const del = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/providers/${deletedId}`);
    expect(del.status).toBe(204);

    expect(readTopModels(s.db, s.team.id).models).toBeNull();
  });
});
