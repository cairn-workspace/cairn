import type { AccountVendor, MachineAccountEntry, MachineCapabilities } from '@cairn/shared';
import { expect, test, vi } from 'vitest';
import { chiefThread, chiefTurnUsage, machine, provider } from '../src/db/schema.js';
import { getSubscriptionQuota } from '../src/services/providers/subscription-quota.js';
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

function runnerAccount(
  values: Omit<MachineAccountEntry, 'paused'> & { paused?: boolean },
): MachineAccountEntry {
  return { paused: false, ...values };
}

function insertRunnerMachine(
  s: TestServer,
  values: {
    id: string;
    name: string;
    lastSeenAt: number;
    vendor?: AccountVendor;
    activeAccountId?: string | null;
    accounts?: Array<Omit<MachineAccountEntry, 'paused'> & { paused?: boolean }>;
  },
): void {
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    ...(values.vendor !== undefined
      ? {
          accounts: {
            [values.vendor]: {
              vendor: values.vendor,
              activeAccountId: values.activeAccountId ?? null,
              accounts: (values.accounts ?? []).map(runnerAccount),
            },
          },
        }
      : {}),
  };
  s.db
    .insert(machine)
    .values({
      id: values.id,
      teamId: s.team.id,
      name: values.name,
      kind: 'local',
      tokenHash: `hash-${values.id}`,
      lastSeenAt: values.lastSeenAt,
      capabilities,
    })
    .run();
}

test('runner subscription quota returns vendor windows, metadata, and 404 for unknown runtimes', async () => {
  const s = bootServer();
  const observedAt = NOW - 30_000;
  const resetIso = '2026-12-01T00:00:00.000Z';
  insertRunnerMachine(s, {
    id: 'm-empty',
    name: 'empty-runner',
    lastSeenAt: NOW,
  });
  insertRunnerMachine(s, {
    id: 'm-claude',
    name: 'claude-runner',
    lastSeenAt: NOW,
    vendor: 'claude',
    activeAccountId: 'acct-1',
    accounts: [
      {
        id: 'acct-1',
        label: 'Personal',
        identity: 'alice@example.com',
        plan: 'max',
        state: 'signed-in',
        usage: {
          updatedAt: observedAt,
          windows: [{ id: 'five_hour', name: '5h', usedPercent: 42, resetsAt: resetIso }],
        },
      },
    ],
  });

  const quota = await getSubscriptionQuota(
    { db: s.db, box: s.secretBox, fetch: vi.fn() },
    s.team.id,
    'subscription',
    'claude',
    new AbortController().signal,
    NOW,
  );
  expect(quota).toMatchObject({
    source: 'vendor',
    quotaStatus: 'available',
    account: {
      id: 'acct-1',
      label: 'Personal',
      email: 'alice@example.com',
      identity: 'alice@example.com',
      plan: 'max',
      state: 'signed-in',
      machineId: 'm-claude',
      machineName: 'claude-runner',
    },
    windows: [
      {
        name: 'five_hour',
        utilization: 0.42,
        resetsAt: Date.parse(resetIso),
        observedAt,
      },
    ],
  });

  const missing = await req(s.app, 'GET', endpoint(s, 'subscription', 'unknown-runtime'));
  expect(missing.status).toBe(404);
});

test('runner subscription quota ranks accounts by state, active flag, email, plan, and lastSeenAt tie-break', async () => {
  const runCase = async (
    machines: Array<{
      id: string;
      lastSeenAt: number;
      activeAccountId?: string | null;
      accounts: Array<Omit<MachineAccountEntry, 'paused'> & { paused?: boolean }>;
    }>,
  ) => {
    const s = bootServer();
    for (const m of machines) {
      insertRunnerMachine(s, {
        id: m.id,
        name: m.id,
        lastSeenAt: m.lastSeenAt,
        vendor: 'claude',
        activeAccountId: m.activeAccountId,
        accounts: m.accounts,
      });
    }
    const quota = await getSubscriptionQuota(
      { db: s.db, box: s.secretBox, fetch: vi.fn() },
      s.team.id,
      'subscription',
      'claude',
      new AbortController().signal,
      NOW,
    );
    return { accountId: quota.account?.id, machineId: quota.account?.machineId };
  };

  expect(
    await runCase([
      {
        id: 'm1',
        lastSeenAt: NOW,
        accounts: [
          { id: 'signed-out', label: 'out', state: 'signed-out' },
          { id: 'signed-in', label: 'in', state: 'signed-in' },
        ],
      },
    ]),
  ).toEqual({ accountId: 'signed-in', machineId: 'm1' });

  expect(
    await runCase([
      {
        id: 'm1',
        lastSeenAt: NOW,
        accounts: [
          { id: 'signed-out', label: 'out', state: 'signed-out' },
          { id: 'unknown', label: 'unk', state: 'unknown' },
        ],
      },
    ]),
  ).toEqual({ accountId: 'unknown', machineId: 'm1' });

  expect(
    await runCase([
      {
        id: 'm1',
        lastSeenAt: NOW,
        activeAccountId: 'acct-active',
        accounts: [
          { id: 'acct-idle', label: 'idle', state: 'signed-in' },
          { id: 'acct-active', label: 'active', state: 'signed-in' },
        ],
      },
    ]),
  ).toEqual({ accountId: 'acct-active', machineId: 'm1' });

  expect(
    await runCase([
      {
        id: 'm1',
        lastSeenAt: NOW,
        accounts: [
          { id: 'no-email', label: 'plain', state: 'signed-in' },
          { id: 'has-email', label: 'bob@example.com', state: 'signed-in' },
        ],
      },
    ]),
  ).toEqual({ accountId: 'has-email', machineId: 'm1' });

  expect(
    await runCase([
      {
        id: 'm1',
        lastSeenAt: NOW,
        accounts: [
          { id: 'no-plan', label: 'plain', state: 'signed-in' },
          { id: 'has-plan', label: 'plain', plan: 'pro', state: 'signed-in' },
        ],
      },
    ]),
  ).toEqual({ accountId: 'has-plan', machineId: 'm1' });

  expect(
    await runCase([
      {
        id: 'm-older',
        lastSeenAt: NOW - 30_000,
        accounts: [{ id: 'a-old', label: 'a', state: 'signed-in' }],
      },
      {
        id: 'm-newer',
        lastSeenAt: NOW - 5_000,
        accounts: [{ id: 'a-new', label: 'a', state: 'signed-in' }],
      },
    ]),
  ).toEqual({ accountId: 'a-new', machineId: 'm-newer' });
});

test('five-hour activity window includes turns recorded at the exact 5-hour boundary', async () => {
  const s = bootServer();
  const id = insertDevinSubscription(s);
  insertTeamThread(s, 'boundary-thread', s.team.id, NOW);
  s.db
    .insert(chiefTurnUsage)
    .values({
      stepId: 'exact-five-hour',
      threadId: 'boundary-thread',
      model: 'devin/fixture',
      createdAt: NOW - 5 * HOUR,
      firstReportAt: NOW - 5 * HOUR,
    })
    .run();

  const quota = await getSubscriptionQuota(
    { db: s.db, box: s.secretBox, fetch: vi.fn() },
    s.team.id,
    'devin',
    id,
    new AbortController().signal,
    NOW,
  );
  expect(quota.activity.fiveHour.runs).toBe(1);
  expect(quota.activity.sevenDay.runs).toBe(1);
});

test('skips decrypting provider keys when usage endpoint is absent or cipher is null', async () => {
  const s = bootServer();
  apiProvider(s, {
    id: 'kimi',
    providerId: 'kimi-coding',
    baseUrl: 'https://api.kimi.com/coding/v1',
  });
  s.db
    .insert(provider)
    .values({
      id: 'go-no-key',
      teamId: s.team.id,
      providerId: 'opencode-go',
      label: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      api: 'openai-completions',
      compat: {},
      apiKeyCipher: null,
      createdBy: s.user.id,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();

  const openSpy = vi.spyOn(s.secretBox, 'open');
  const fetch = vi.fn();

  const kimiQuota = await getSubscriptionQuota(
    { db: s.db, box: s.secretBox, fetch },
    s.team.id,
    'kimi-coding',
    'kimi',
    new AbortController().signal,
    NOW,
  );
  const goQuota = await getSubscriptionQuota(
    { db: s.db, box: s.secretBox, fetch },
    s.team.id,
    'opencode-go',
    'go-no-key',
    new AbortController().signal,
    NOW,
  );

  expect(kimiQuota.source).toBe('cairn');
  expect(goQuota.source).toBe('cairn');
  expect(openSpy).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('seven-day SQL cutoff enforces exact inclusive boundary and preserves multi-row future-clock stepId exclusion', async () => {
  const s = bootServer();
  const id = insertDevinSubscription(s);
  insertTeamThread(s, 'seven-day-thread', s.team.id, NOW);
  const sevenDayCutoff = NOW - 7 * 24 * HOUR;

  s.db
    .insert(chiefTurnUsage)
    .values([
      {
        stepId: 'exact-seven-day',
        threadId: 'seven-day-thread',
        model: 'devin/fixture',
        createdAt: sevenDayCutoff,
        firstReportAt: sevenDayCutoff,
      },
      {
        stepId: 'too-old-by-1ms',
        threadId: 'seven-day-thread',
        model: 'devin/fixture',
        createdAt: sevenDayCutoff - 1,
        firstReportAt: sevenDayCutoff - 1,
      },
      {
        stepId: 'mixed-future-step',
        threadId: 'seven-day-thread',
        model: 'devin/model-a',
        createdAt: NOW - HOUR,
        firstReportAt: NOW - HOUR,
      },
      {
        stepId: 'mixed-future-step',
        threadId: 'seven-day-thread',
        model: 'devin/model-b',
        createdAt: NOW + HOUR,
        firstReportAt: NOW + HOUR,
      },
    ])
    .run();

  const quota = await getSubscriptionQuota(
    { db: s.db, box: s.secretBox, fetch: vi.fn() },
    s.team.id,
    'devin',
    id,
    new AbortController().signal,
    NOW,
  );
  expect(quota.activity.sevenDay.runs).toBe(1);
  expect(quota.activity.fiveHour.runs).toBe(0);
});

test('GET /subscription-quota caches provider usage probes across consecutive requests', async () => {
  let probeCalls = 0;
  const s = bootServer({
    oauthFetch: async () => {
      probeCalls += 1;
      return new Response(
        JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: '18.5' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  apiProvider(s, {
    id: 'ds-cached',
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
  });

  const first = await req(
    s.app,
    'GET',
    `/api/teams/${s.team.id}/subscription-quota/deepseek/ds-cached`,
  );
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    source: 'vendor',
    balances: [{ currency: 'USD', total: 18.5 }],
  });

  const second = await req(
    s.app,
    'GET',
    `/api/teams/${s.team.id}/subscription-quota/deepseek/ds-cached`,
  );
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({
    source: 'vendor',
    balances: [{ currency: 'USD', total: 18.5 }],
  });
  expect(probeCalls).toBe(1);
});

test('codebuddy runner subscription account is exposed through subscription-quota endpoint', async () => {
  const s = bootServer();
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    accounts: {
      codebuddy: {
        activeAccountId: 'cb-1',
        accounts: [
          {
            id: 'cb-1',
            label: 'CodeBuddy Pro',
            identity: 'dev@codebuddy.example.test',
            plan: 'Pro',
            state: 'signed-in',
            paused: false,
          },
        ],
      },
    },
  };
  s.db
    .insert(machine)
    .values({
      id: 'm-codebuddy',
      teamId: s.team.id,
      name: 'Mac mini',
      tokenHash: 'hash-m-codebuddy',
      online: true,
      lastSeenAt: NOW,
      capabilities,
    })
    .run();

  const quota = await getSubscriptionQuota(
    { db: s.db, box: s.secretBox, fetch: vi.fn() },
    s.team.id,
    'subscription',
    'codebuddy',
    new AbortController().signal,
    NOW,
  );
  expect(quota.account).toMatchObject({
    id: 'cb-1',
    label: 'CodeBuddy Pro',
    email: 'dev@codebuddy.example.test',
    plan: 'Pro',
    state: 'signed-in',
    machineId: 'm-codebuddy',
    machineName: 'Mac mini',
  });
});

test('doubao runner subscription account is exposed through subscription-quota endpoint for doubao and acp:doubao', async () => {
  const s = bootServer();
  const resetIso = new Date(NOW + 2 * 3_600_000).toISOString();
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    accounts: {
      doubao: {
        activeAccountId: 'db-1',
        accounts: [
          {
            id: 'db-1',
            label: 'Doubao Pro',
            identity: 'dev@doubao.example.test',
            plan: 'Pro',
            state: 'signed-in',
            paused: false,
            usage: {
              updatedAt: NOW - 5_000,
              windows: [
                {
                  id: 'primary_5h',
                  name: '5h Window',
                  usedPercent: 35,
                  resetsAt: resetIso,
                },
              ],
            },
          },
        ],
      },
    },
  };
  s.db
    .insert(machine)
    .values({
      id: 'm-doubao',
      teamId: s.team.id,
      name: 'Mac mini',
      tokenHash: 'hash-m-doubao',
      online: true,
      lastSeenAt: NOW,
      capabilities,
    })
    .run();

  for (const runtimeId of ['doubao', 'acp:doubao']) {
    const quota = await getSubscriptionQuota(
      { db: s.db, box: s.secretBox, fetch: vi.fn() },
      s.team.id,
      'subscription',
      runtimeId,
      new AbortController().signal,
      NOW,
    );
    expect(quota.source).toBe('vendor');
    expect(quota.quotaStatus).toBe('available');
    expect(quota.account).toMatchObject({
      id: 'db-1',
      label: 'Doubao Pro',
      email: 'dev@doubao.example.test',
      plan: 'Pro',
      state: 'signed-in',
      machineId: 'm-doubao',
      machineName: 'Mac mini',
    });
    expect(quota.windows).toEqual([
      {
        name: 'primary_5h',
        utilization: 0.35,
        resetsAt: Date.parse(resetIso),
        observedAt: NOW - 5_000,
      },
    ]);
  }
});
