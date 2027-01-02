import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  CATALOG_CACHE_TTL_MS,
  getModelLiveness,
  invalidateRelayCatalogCache,
  markModelDead,
  noteModelFailure,
  refreshAllRelayCatalogs,
  refreshRelayCatalog,
} from '../src/accounts/providers/model-liveness.js';
import { updateProvider } from '../src/accounts/providers/providers.js';
import { machine, session } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { bootServer, insertMachine, machineHeaders, req } from './helpers.js';

let server: Server;
let origin = '';
const paths: string[] = [];
const authorizations: string[] = [];
let providerCount = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    paths.push(request.url ?? '');
    authorizations.push(request.headers.authorization ?? '');
    if (
      request.url?.endsWith('/v1/models') ||
      request.url?.endsWith('/v4/models') ||
      request.url?.endsWith('/v1beta/openai/models')
    ) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'listed-model' }] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('refreshRelayCatalog probes the models list under the base URL', () => {
  test.each([
    ['/v1', '/v1/models'],
    ['/v1/', '/v1/models'],
    ['/api/coding/paas/v4', '/api/coding/paas/v4/models'],
    ['', '/v1/models'],
    ['/anthropic', '/anthropic/v1/models'],
    ['/v1beta/openai', '/v1beta/openai/models'],
  ])('base URL ending %j requests %s', async (suffix, expected) => {
    const s = bootServer();
    try {
      providerCount += 1;
      const providerId = `probe-${providerCount}`;
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
        providerId,
        label: 'Probe',
        baseUrl: `${origin}${suffix}`,
        api: 'openai-completions',
        apiKey: 'sk-probe',
        models: [{ id: 'listed-model', name: 'Listed' }],
      });
      expect(res.status).toBe(201);
      paths.length = 0;
      await refreshRelayCatalog({ db: s.db, box: s.secretBox }, s.team.id, providerId);
      expect(paths).toEqual([expected]);
      expect(getModelLiveness(s.team.id, providerId, 'listed-model')).toBe('alive');
    } finally {
      s.dispose();
    }
  });
});

test('a static API key provider is probed with its stored bearer key', async () => {
  const s = bootServer();
  try {
    const providerId = 'probe-api-key';
    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId,
      label: 'Relay API Key',
      baseUrl: `${origin}/v1`,
      api: 'openai-completions',
      apiKey: 'api-key-fixture',
      models: [{ id: 'listed-model', name: 'Listed' }],
    });
    expect(res.status).toBe(201);
    authorizations.length = 0;
    await refreshRelayCatalog({ db: s.db, box: s.secretBox }, s.team.id, providerId);
    expect(authorizations).toEqual(['Bearer api-key-fixture']);
  } finally {
    s.dispose();
  }
});

test("liveness state is scoped per team: one team cannot share another team's catalog or dead marks", async () => {
  const a = bootServer();
  const b = bootServer();
  try {
    expect(a.team.id).not.toBe(b.team.id);
    for (const s of [a, b]) {
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
        providerId: 'shared-relay',
        label: 'Relay',
        baseUrl: `${origin}/v1`,
        api: 'openai-completions',
        apiKey: 'sk-probe',
        models: [{ id: 'listed-model', name: 'Listed' }],
      });
      expect(res.status).toBe(201);
    }
    await refreshRelayCatalog({ db: a.db, box: a.secretBox }, a.team.id, 'shared-relay');
    expect(getModelLiveness(a.team.id, 'shared-relay', 'listed-model')).toBe('alive');
    expect(getModelLiveness(b.team.id, 'shared-relay', 'listed-model')).toBe('unknown');
    markModelDead(a.team.id, 'shared-relay', 'listed-model');
    expect(getModelLiveness(b.team.id, 'shared-relay', 'listed-model')).not.toBe('dead');
    expect(getModelLiveness(a.team.id, 'shared-relay', 'listed-model')).toBe('dead');
  } finally {
    a.dispose();
    b.dispose();
  }
});

test('markModelDead handles uncached providers and dead marks expire after 10 minutes while alive stays alive', async () => {
  const s = bootServer();
  let now = 10_000_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    markModelDead(s.team.id, 'never-cached', 'ghost-model');
    expect(getModelLiveness(s.team.id, 'never-cached', 'ghost-model')).toBe('dead');

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'ttl-relay',
      label: 'TTL Relay',
      baseUrl: `${origin}/v1`,
      api: 'openai-completions',
      apiKey: 'sk-probe',
      models: [{ id: 'listed-model', name: 'Listed' }],
    });
    expect(res.status).toBe(201);
    await refreshRelayCatalog({ db: s.db, box: s.secretBox }, s.team.id, 'ttl-relay');
    expect(getModelLiveness(s.team.id, 'ttl-relay', 'listed-model')).toBe('alive');

    now += 10 * 60_000 + 1;
    expect(getModelLiveness(s.team.id, 'ttl-relay', 'listed-model')).toBe('alive');

    markModelDead(s.team.id, 'ttl-relay', 'listed-model');
    expect(getModelLiveness(s.team.id, 'ttl-relay', 'listed-model')).toBe('dead');
    now += 10 * 60_000;
    expect(getModelLiveness(s.team.id, 'ttl-relay', 'listed-model')).toBe('unknown');
  } finally {
    nowSpy.mockRestore();
    s.dispose();
  }
});

test('refreshAllRelayCatalogs respects CATALOG_CACHE_TTL_MS, deduplicates concurrent calls, backs off failures, and invalidates on updateProvider', async () => {
  const s = bootServer();
  let now = 30_000_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const okRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'relay-cached',
      label: 'Cached Relay',
      baseUrl: `${origin}/v1`,
      api: 'openai-completions',
      apiKey: 'sk-cached',
      models: [{ id: 'listed-model', name: 'Listed' }],
    });
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as { id: string };

    const failRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'relay-404',
      label: 'Failing Relay',
      baseUrl: `${origin}/missing/v2`,
      api: 'openai-completions',
      apiKey: 'sk-fail',
      models: [{ id: 'ghost-model', name: 'Ghost' }],
    });
    expect(failRes.status).toBe(201);

    const deps = { db: s.db, box: s.secretBox };
    paths.length = 0;

    await Promise.all([
      refreshAllRelayCatalogs(deps, s.team.id),
      refreshAllRelayCatalogs(deps, s.team.id),
      refreshAllRelayCatalogs(deps, s.team.id),
    ]);
    expect(paths.sort()).toEqual(['/missing/v2/models', '/v1/models']);

    paths.length = 0;
    now += CATALOG_CACHE_TTL_MS - 1;
    await refreshAllRelayCatalogs(deps, s.team.id);
    expect(paths).toEqual([]);

    await refreshAllRelayCatalogs(deps, s.team.id, { force: true });
    expect(paths.sort()).toEqual(['/missing/v2/models', '/v1/models']);

    paths.length = 0;
    invalidateRelayCatalogCache(s.team.id, 'relay-404');
    await refreshAllRelayCatalogs(deps, s.team.id);
    expect(paths).toEqual(['/missing/v2/models']);

    paths.length = 0;
    updateProvider(deps, s.team.id, created.id, { apiKey: 'sk-rotated' });
    await refreshAllRelayCatalogs(deps, s.team.id);
    expect(paths).toEqual(['/v1/models']);

    paths.length = 0;
    now += CATALOG_CACHE_TTL_MS;
    await refreshAllRelayCatalogs(deps, s.team.id);
    expect(paths.sort()).toEqual(['/missing/v2/models', '/v1/models']);
  } finally {
    nowSpy.mockRestore();
    s.dispose();
  }
});

test.each([
  ['claude', 'claude-old', 'claude', 'claude-old'],
  ['pi', 'relay/vendor/old', 'relay', 'vendor/old'],
] as const)(
  'a %s worker refused for %s turns that model dead',
  async (runtime, model, provider, modelId) => {
    const s = bootServer();
    try {
      const token = `worker-${runtime}`;
      const machineId = insertMachine(s, { name: 'runner', kind: 'remote' });
      s.db
        .update(machine)
        .set({ tokenHash: sha256Hex(token) })
        .where(eq(machine.id, machineId))
        .run();
      const created = await s.app.request('/api/machine/oar/sessions', {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({
          teamId: s.team.id,
          kind: 'worker',
          runtime,
          runtimeSessionId: 'r1',
        }),
      });
      const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
      s.db.update(session).set({ machineId }).where(eq(session.id, sessionId)).run();
      oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, { model });
      const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({
          sessionId,
          runEpoch: 1,
          records: [
            {
              oarSeq: 0,
              at: Date.now(),
              kind: 'error',
              payload: {
                event: 'turn_ended',
                outcome: 'failed',
                failure: 'provider',
                status: 404,
                reason: `model ${modelId} not found`,
              },
            },
          ],
        }),
      });
      expect(appended.status).toBe(200);
      expect(getModelLiveness(s.team.id, provider, modelId)).toBe('unknown');
      const ended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({ sessionId, runEpoch: 1, status: 'failed' }),
      });
      expect(ended.status).toBe(200);
      expect(getModelLiveness(s.team.id, provider, modelId)).toBe('dead');
    } finally {
      s.dispose();
    }
  },
);

test('a failure without a model marks nothing', () => {
  const evidence = { failure: 'model_unavailable' };
  noteModelFailure({ teamId: 'team-none', provider: 'relay', modelId: null }, evidence);
  expect(getModelLiveness('team-none', 'relay', '')).toBe('unknown');
  noteModelFailure({ teamId: 'team-none', provider: 'relay', modelId: 'm' }, evidence);
  expect(getModelLiveness('team-none', 'relay', 'm')).toBe('dead');
});
