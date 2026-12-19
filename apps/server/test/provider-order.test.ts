import { afterAll, expect, test } from 'vitest';
import { createProvider } from '../src/services/providers/providers.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

function relay(s: TestServer, providerId: string): string {
  return createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      body: {
        providerId,
        label: providerId,
        baseUrl: 'http://127.0.0.1:8798/v1',
        api: 'openai-completions',
        apiKey: `${providerId}-key`,
        models: [{ id: `${providerId}-model`, name: `${providerId}-model` }],
      },
      createdBy: s.user.id,
    },
  ).id;
}

function world() {
  const s = bootServer();
  servers.push(s);
  const firstKey = `provider:${relay(s, 'workbuddy')}`;
  const secondKey = `provider:${relay(s, 'relaybox')}`;
  return { s, firstKey, secondKey };
}

const sourceProviders = async (s: TestServer) => {
  const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/model-sources`);
  const body = (await res.json()) as { sources: { provider?: string }[] };
  return body.sources.map((source) => source.provider);
};

test('a saved provider order comes back with the providers and orders every model source', async () => {
  const { s, firstKey, secondKey } = world();
  expect(await sourceProviders(s)).toEqual(['workbuddy', 'relaybox']);

  const put = await req(s.app, 'PUT', `/api/teams/${s.team.id}/provider-order`, {
    order: [secondKey, firstKey],
  });
  expect(put.status).toBe(200);

  const providers = await req(s.app, 'GET', `/api/teams/${s.team.id}/providers`);
  expect(((await providers.json()) as { order: string[] }).order).toEqual([secondKey, firstKey]);
  expect(await sourceProviders(s)).toEqual(['relaybox', 'workbuddy']);
});

test('an order with an unknown key shape or a duplicate is refused', async () => {
  const { s, firstKey } = world();
  for (const order of [['machine:1'], [firstKey, firstKey]]) {
    const res = await req(s.app, 'PUT', `/api/teams/${s.team.id}/provider-order`, { order });
    expect(res.status).toBe(400);
  }
});
