import { expect, test, vi } from 'vitest';
import {
  clearProviderUsageCache,
  hasProviderUsageEndpoint,
  PROVIDER_USAGE_CACHE_TTL_MS,
  PROVIDER_USAGE_ERROR_TTL_MS,
  parseDeepSeekBalance,
  parseMoonshotBalance,
  parseOpenCodeGoUsage,
  parseOpenRouterKey,
  readProviderUsage,
} from '../src/services/providers/provider-usage.js';

const NOW = Date.UTC(2026, 10, 29, 4);

test('OpenCode Go meters become the five-hour, weekly and monthly windows', () => {
  const usage = parseOpenCodeGoUsage(
    {
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-29T10:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-05T00:00:00.000Z' },
      },
    },
    NOW,
  );
  expect(usage).toEqual({
    balances: [],
    windows: [
      {
        name: 'five_hour',
        utilization: 0.3,
        resetsAt: Date.parse('2026-11-29T10:00:00.000Z'),
        observedAt: NOW,
      },
      {
        name: 'seven_day',
        utilization: 1,
        resetsAt: Date.parse('2026-12-01T00:00:00.000Z'),
        observedAt: NOW,
      },
      {
        name: 'billing_period',
        utilization: 0.5,
        resetsAt: Date.parse('2026-12-05T00:00:00.000Z'),
        observedAt: NOW,
      },
    ],
  });
});

test.each([[{}], [{ usage: { rolling: { percent: '30' } } }], [{ usage: 'ok' }], [null]])(
  'OpenCode Go ignores a body it cannot read (%#)',
  (body) => {
    expect(parseOpenCodeGoUsage(body, NOW)).toEqual({ windows: [], balances: [] });
  },
);

test('an OpenRouter key with a spending cap becomes a credit window', () => {
  expect(
    parseOpenRouterKey(
      { data: { label: 'sk-or-fixture', limit: 100, usage: 25.5, limit_remaining: 74.5 } },
      NOW,
    ),
  ).toEqual({
    balances: [],
    windows: [{ name: 'credit', utilization: 0.255, resetsAt: null, observedAt: NOW }],
  });
});

test('an OpenRouter key without a cap reports its remaining credits', () => {
  expect(parseOpenRouterKey({ data: { limit: null, usage: 3, limit_remaining: 12 } }, NOW)).toEqual(
    { windows: [], balances: [{ currency: 'USD', total: 12 }] },
  );
});

test('DeepSeek balance keeps every currency it reports', () => {
  expect(
    parseDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00' },
        { currency: 'USD', total_balance: '8.76', granted_balance: '0.00' },
      ],
    }),
  ).toEqual({
    windows: [],
    balances: [
      { currency: 'CNY', total: 110 },
      { currency: 'USD', total: 8.76 },
    ],
  });
});

test('Moonshot balance is the available amount in USD', () => {
  expect(
    parseMoonshotBalance({ code: 0, data: { available_balance: 105.25, cash_balance: 100 } }),
  ).toEqual({ windows: [], balances: [{ currency: 'USD', total: 105.25 }] });
});

test.each([
  [{ balance_infos: [{ currency: 'CNY', total_balance: 'not a number' }] }],
  [{ balance_infos: 'none' }],
  [{ data: { available_balance: '105' } }],
])('a malformed balance body (%#) reads as empty', (body) => {
  expect(parseDeepSeekBalance(body).balances).toEqual([]);
  expect(parseMoonshotBalance(body).balances).toEqual([]);
});

test('only providers with a first-party usage endpoint are probed', () => {
  for (const id of ['opencode-go', 'openrouter', 'deepseek', 'moonshotai', 'moonshotai-cn']) {
    expect(hasProviderUsageEndpoint(id)).toBe(true);
  }
  for (const id of ['opencode', 'kimi-coding', 'qwen-token-plan', 'xiaomi-token-plan-ams']) {
    expect(hasProviderUsageEndpoint(id)).toBe(false);
  }
});

test('readProviderUsage probes each supported endpoint with bearer auth and parses results', async () => {
  const cases = [
    {
      providerId: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      expectedUrl: 'https://opencode.ai/inference/go/v1/usage',
      body: { usage: { rolling: { status: 'ok', percent: 25 } } },
      expected: {
        windows: [{ name: 'five_hour', utilization: 0.25, resetsAt: null, observedAt: NOW }],
        balances: [],
      },
    },
    {
      providerId: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      expectedUrl: 'https://openrouter.ai/api/v1/key',
      body: { data: { limit: null, usage: 1, limit_remaining: 42 } },
      expected: { windows: [], balances: [{ currency: 'USD', total: 42 }] },
    },
    {
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      expectedUrl: 'https://api.deepseek.com/user/balance',
      body: { balance_infos: [{ currency: 'cny', total_balance: '88.5' }] },
      expected: { windows: [], balances: [{ currency: 'CNY', total: 88.5 }] },
    },
    {
      providerId: 'moonshotai',
      baseUrl: 'https://api.moonshot.ai/v1',
      expectedUrl: 'https://api.moonshot.ai/v1/users/me/balance',
      body: { data: { available_balance: 19 } },
      expected: { windows: [], balances: [{ currency: 'USD', total: 19 }] },
    },
    {
      providerId: 'moonshotai-cn',
      baseUrl: 'https://api.moonshot.cn/v1',
      expectedUrl: 'https://api.moonshot.cn/v1/users/me/balance',
      body: { data: { available_balance: 77 } },
      expected: { windows: [], balances: [{ currency: 'USD', total: 77 }] },
    },
  ];

  for (const item of cases) {
    const fetch = vi.fn(async () => Response.json(item.body));
    const result = await readProviderUsage(
      { fetch, signal: new AbortController().signal, now: NOW },
      { providerId: item.providerId, baseUrl: item.baseUrl, apiKey: 'fixture-key' },
    );
    expect(fetch).toHaveBeenCalledWith(
      item.expectedUrl,
      expect.objectContaining({
        redirect: 'error',
        headers: { authorization: 'Bearer fixture-key' },
      }),
    );
    expect(result).toEqual(item.expected);
  }
});

test('readProviderUsage returns empty without fetching for unknown providers or invalid URLs', async () => {
  const fetch = vi.fn();
  const signal = new AbortController().signal;

  expect(
    await readProviderUsage(
      { fetch, signal, now: NOW },
      { providerId: 'unknown-provider', baseUrl: 'https://example.com', apiKey: 'fixture-key' },
    ),
  ).toEqual({ windows: [], balances: [] });

  for (const providerId of [
    'opencode-go',
    'openrouter',
    'deepseek',
    'moonshotai',
    'moonshotai-cn',
  ]) {
    expect(
      await readProviderUsage(
        { fetch, signal, now: NOW },
        { providerId, baseUrl: 'not-a-valid-url', apiKey: 'fixture-key' },
      ),
    ).toEqual({ windows: [], balances: [] });
  }

  expect(fetch).not.toHaveBeenCalled();
});

test('readProviderUsage returns empty on non-ok responses and network errors', async () => {
  const signal = new AbortController().signal;
  const badResponse = new Response('unavailable', { status: 503 });
  expect(
    await readProviderUsage(
      { fetch: vi.fn(async () => badResponse), signal, now: NOW },
      { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-key' },
    ),
  ).toEqual({ windows: [], balances: [] });

  expect(
    await readProviderUsage(
      {
        fetch: vi.fn(async () => {
          throw new Error('network down');
        }),
        signal,
        now: NOW,
      },
      { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-key' },
    ),
  ).toEqual({ windows: [], balances: [] });
});

test('readProviderUsage caches successes for 60s, busts on key/URL change or clear, and expires after TTL', async () => {
  let calls = 0;
  const fetchFn = vi.fn(async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: String(calls * 10) }] }),
      { status: 200 },
    );
  });
  const signal = new AbortController().signal;

  const first = await readProviderUsage(
    { fetch: fetchFn, signal, now: NOW },
    { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'key-a' },
  );
  expect(first.balances).toEqual([{ currency: 'USD', total: 10 }]);
  first.balances.pop();

  const warm = await readProviderUsage(
    { fetch: fetchFn, signal, now: NOW + PROVIDER_USAGE_CACHE_TTL_MS - 1 },
    { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'key-a' },
  );
  expect(warm.balances).toEqual([{ currency: 'USD', total: 10 }]);
  expect(calls).toBe(1);

  const differentKey = await readProviderUsage(
    { fetch: fetchFn, signal, now: NOW + 1_000 },
    { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'key-b' },
  );
  expect(differentKey.balances).toEqual([{ currency: 'USD', total: 20 }]);
  expect(calls).toBe(2);

  const differentUrl = await readProviderUsage(
    { fetch: fetchFn, signal, now: NOW + 1_000 },
    { providerId: 'deepseek', baseUrl: 'https://alt.deepseek.com', apiKey: 'key-a' },
  );
  expect(differentUrl.balances).toEqual([{ currency: 'USD', total: 30 }]);
  expect(calls).toBe(3);

  const expired = await readProviderUsage(
    { fetch: fetchFn, signal, now: NOW + PROVIDER_USAGE_CACHE_TTL_MS },
    { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'key-a' },
  );
  expect(expired.balances).toEqual([{ currency: 'USD', total: 40 }]);
  expect(calls).toBe(4);

  clearProviderUsageCache(fetchFn);
  const afterClear = await readProviderUsage(
    { fetch: fetchFn, signal, now: NOW + PROVIDER_USAGE_CACHE_TTL_MS + 1 },
    { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'key-a' },
  );
  expect(afterClear.balances).toEqual([{ currency: 'USD', total: 50 }]);
  expect(calls).toBe(5);
});

test('readProviderUsage deduplicates concurrent probes and isolates per-caller aborts', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchFn = vi.fn(async () => {
    calls += 1;
    await gate;
    return new Response(
      JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: '42.5' }] }),
      { status: 200 },
    );
  });

  const controller1 = new AbortController();
  const controller2 = new AbortController();
  const providerCfg = {
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'shared-key',
  };

  const p1 = readProviderUsage(
    { fetch: fetchFn, signal: controller1.signal, now: NOW },
    providerCfg,
  );
  const p2 = readProviderUsage(
    { fetch: fetchFn, signal: controller2.signal, now: NOW },
    providerCfg,
  );
  controller1.abort();
  expect(await p1).toEqual({ windows: [], balances: [] });

  release();
  expect(await p2).toEqual({ windows: [], balances: [{ currency: 'USD', total: 42.5 }] });
  expect(calls).toBe(1);
});

test('readProviderUsage caches transient failures for 10s then retries', async () => {
  let calls = 0;
  const fetchFn = vi.fn(async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('down', { status: 503 });
    }
    return new Response(
      JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: '99' }] }),
      { status: 200 },
    );
  });
  const signal = new AbortController().signal;
  const providerCfg = {
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'retry-key',
  };

  expect(await readProviderUsage({ fetch: fetchFn, signal, now: NOW }, providerCfg)).toEqual({
    windows: [],
    balances: [],
  });
  expect(calls).toBe(1);

  expect(
    await readProviderUsage(
      { fetch: fetchFn, signal, now: NOW + PROVIDER_USAGE_ERROR_TTL_MS - 1 },
      providerCfg,
    ),
  ).toEqual({ windows: [], balances: [] });
  expect(calls).toBe(1);

  expect(
    await readProviderUsage(
      { fetch: fetchFn, signal, now: NOW + PROVIDER_USAGE_ERROR_TTL_MS },
      providerCfg,
    ),
  ).toEqual({ windows: [], balances: [{ currency: 'USD', total: 99 }] });
  expect(calls).toBe(2);
});
