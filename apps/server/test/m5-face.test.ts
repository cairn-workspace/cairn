import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { provider as providerTable } from '../src/db/schema.js';
import { bootServer, issueApiKey, postProject, req, seedTaskModel } from './helpers.js';

async function setupWorld(opts: { pingIntervalMs?: number } = {}) {
  const s = bootServer({
    claimHoldMs: 250,
    pingIntervalMs: opts.pingIntervalMs ?? 3_600_000,
  });
  const apiKey = await issueApiKey(s);
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-m5',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const enrollRes = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId: s.team.id, name: 'm5-mbp', cliVersion: '0.1.0' })),
  });

  const { machineId } = (await enrollRes.json()) as { token: string; machineId: string };
  seedTaskModel(s, { provider: 'stub-gw', modelId: 'stub-model' });
  const projectId = await postProject(s.app);
  await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'M5 探针',
    spec: '探针 spec',
  });
  return { s, machineId, projectId };
}

describe('M5 vocabulary completion surface (02 section 6.1 canonical)', () => {
  test('models/progress/telemetry surface', async () => {
    const { s } = await setupWorld();
    try {
      const models = (await (await req(s.app, 'GET', `/api/teams/${s.team.id}/models`)).json()) as {
        id: string;
        providerId: string;
        providerLabel: string;
      }[];
      expect(models).toEqual([
        {
          id: 'stub-model',
          name: 'stub-model',
          providerId: 'stub-gw',
          providerLabel: 'Stub Gateway',
        },
      ]);

      const progress = (await (
        await req(s.app, 'GET', `/api/teams/${s.team.id}/progress`)
      ).json()) as { todos: { total: number; byPhase: Record<string, number> } };
      expect(progress.todos.total).toBe(1);
      expect(progress.todos.byPhase.todo).toBe(1);
    } finally {
      s.dispose();
    }
  });
});

describe('pure API hosting (no static SPA)', () => {
  test('GET / and deep /app routes return 404 JSON', async () => {
    const { s } = await setupWorld();
    try {
      const root = await req(s.app, 'GET', '/');
      expect(root.status).toBe(404);
      expect(await root.json()).toEqual({ error: 'Not found' });
      const deep = await req(s.app, 'GET', '/app/todo/whatever');
      expect(deep.status).toBe(404);
      expect(await deep.json()).toEqual({ error: 'Not found' });
    } finally {
      s.dispose();
    }
  });
});
