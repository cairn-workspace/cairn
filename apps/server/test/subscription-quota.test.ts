import { expect, test, vi } from 'vitest';
import { chiefThread, chiefTurnUsage, provider } from '../src/db/schema.js';
import { bootServer, insertDevinSubscription, req, type TestServer } from './helpers.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 28, 4);
const API_KEY = 'fixture-api-key-not-a-secret';
const endpoint = (s: TestServer, kind: string, id: string) =>
  `/api/teams/${s.team.id}/subscription-quota/${kind}/${id}`;

function insertTeamThread(s: TestServer, id: string, teamId: string, at: number): void {
  s.db
    .insert(chiefThread)
    .values({
      id,
      teamId,
      chiefId: id,
      userId: s.user.id,
      title: id,
      createdAt: at,
      updatedAt: at,
      sessionId: id,
      sessionOpenedAt: at,
    })
    .run();
}

function apiProvider(
  s: TestServer,
  values: { id: string; providerId: string; baseUrl: string },
): void {
  s.db
    .insert(provider)
    .values({
      id: values.id,
      teamId: s.team.id,
      providerId: values.providerId,
      label: values.providerId,
      baseUrl: values.baseUrl,
      api: 'openai-completions',
      compat: {},
      apiKeyCipher: s.secretBox.seal(API_KEY),
      createdBy: s.user.id,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
}

function countedTurn(s: TestServer, providerId: string): void {
  const now = Date.now();
  insertTeamThread(s, 'counted-thread', s.team.id, now);
  s.db
    .insert(chiefTurnUsage)
    .values({
      stepId: 'counted-turn',
      threadId: 'counted-thread',
      model: `${providerId}/fixture`,
      createdAt: now,
      firstReportAt: now,
    })
    .run();
}

test('devin recorded activity is scoped and uses rolling turn times', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  const id = insertDevinSubscription(s);
  const now = Date.now();
  insertTeamThread(s, 'local-chief', s.team.id, now);
  insertTeamThread(s, 'foreign-chief', 'foreign-team', now);
  for (const [stepId, threadId, hoursAgo] of [
    ['recent', 'local-chief', 1],
    ['yesterday', 'local-chief', 24],
    ['old', 'local-chief', 170],
    ['other', 'foreign-chief', 1],
    ['future', 'local-chief', -1],
  ] as const) {
    s.db
      .insert(chiefTurnUsage)
      .values({
        stepId,
        threadId,
        model: 'devin/fixture',
        createdAt: now - hoursAgo * HOUR,
        firstReportAt: now - hoursAgo * HOUR,
      })
      .run();
  }
  const res = await req(s.app, 'GET', endpoint(s, 'devin', id));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: {
      fiveHour: { runs: 1, limited: 0 },
      sevenDay: { runs: 2, limited: 0 },
      resetsAt: null,
    },
  });
  expect(fetch).not.toHaveBeenCalled();
});

test('scoped read refuses an unknown team, record, or kind and does not touch upstream', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, {
    id: 'go',
    providerId: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  for (const path of [
    endpoint(s, 'opencode-go', 'foreign'),
    endpoint(s, 'custom', 'go'),
    endpoint(s, 'opencode-go', 'go').replace(s.team.id, 'unknown-team'),
  ]) {
    expect((await req(s.app, 'GET', path)).status).toBe(404);
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('a provider with no vendor usage endpoint answers with Cairn counts, not a read failure', async () => {
  const fetch = vi.fn();
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, {
    id: 'kimi',
    providerId: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding/v1',
  });
  countedTurn(s, 'kimi-coding');
  const res = await req(s.app, 'GET', endpoint(s, 'kimi-coding', 'kimi'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    source: 'cairn',
    balances: [],
    windows: [],
    activity: {
      fiveHour: { runs: 1, limited: 0 },
      sevenDay: { runs: 1, limited: 0 },
      resetsAt: null,
    },
  });
  expect(fetch).not.toHaveBeenCalled();
});

test('OpenCode Go reads its official usage meters with the saved key', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-29T10:00:00.000Z' },
        weekly: { status: 'ok', percent: 55, resetsAt: '2026-12-01T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 20, resetsAt: '2026-12-05T00:00:00.000Z' },
      },
    }),
  );
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, {
    id: 'go',
    providerId: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  countedTurn(s, 'opencode-go');
  const res = await req(s.app, 'GET', endpoint(s, 'opencode-go', 'go'));
  expect(res.status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(
    'https://opencode.ai/inference/go/v1/usage',
    expect.objectContaining({
      redirect: 'error',
      headers: { authorization: `Bearer ${API_KEY}` },
    }),
  );
  const data = (await res.json()) as Record<string, unknown>;
  expect(data.source).toBe('vendor');
  expect(data.windows).toEqual([
    {
      name: 'five_hour',
      utilization: 0.3,
      resetsAt: Date.parse('2026-11-29T10:00:00.000Z'),
      observedAt: expect.any(Number),
    },
    {
      name: 'seven_day',
      utilization: 0.55,
      resetsAt: Date.parse('2026-12-01T00:00:00.000Z'),
      observedAt: expect.any(Number),
    },
    {
      name: 'billing_period',
      utilization: 0.2,
      resetsAt: Date.parse('2026-12-05T00:00:00.000Z'),
      observedAt: expect.any(Number),
    },
  ]);
  expect(JSON.stringify(data)).not.toMatch(/fixture-api-key/);
});

test('OpenRouter reads the key cap, and its balance when the key has no cap', async () => {
  for (const [body, expected] of [
    [
      { data: { limit: 100, usage: 25, limit_remaining: 75 } },
      {
        source: 'vendor',
        balances: [],
        windows: [
          { name: 'credit', utilization: 0.25, resetsAt: null, observedAt: expect.any(Number) },
        ],
      },
    ],
    [
      { data: { limit: null, usage: 25, limit_remaining: 75 } },
      { source: 'vendor', windows: [], balances: [{ currency: 'USD', total: 75 }] },
    ],
  ] as const) {
    const s = bootServer({ oauthFetch: async () => Response.json(body) });
    apiProvider(s, {
      id: 'router',
      providerId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    const res = await req(s.app, 'GET', endpoint(s, 'openrouter', 'router'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(expected);
  }
});

test('DeepSeek reports its account balance', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00' }],
    }),
  );
  const s = bootServer({ oauthFetch: fetch });
  apiProvider(s, { id: 'ds', providerId: 'deepseek', baseUrl: 'https://api.deepseek.com' });
  const res = await req(s.app, 'GET', endpoint(s, 'deepseek', 'ds'));
  expect(res.status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(
    'https://api.deepseek.com/user/balance',
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(await res.json()).toMatchObject({
    source: 'vendor',
    balances: [{ currency: 'CNY', total: 110 }],
  });
});

test('a failing vendor probe keeps the recorded counts instead of an error', async () => {
  const s = bootServer({ oauthFetch: async () => new Response('nope', { status: 500 }) });
  apiProvider(s, {
    id: 'go-down',
    providerId: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  });
  countedTurn(s, 'opencode-go');
  const res = await req(s.app, 'GET', endpoint(s, 'opencode-go', 'go-down'));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    source: 'cairn',
    windows: [],
    balances: [],
    activity: { fiveHour: { runs: 1, limited: 0 } },
  });
});
