import type { ModelSourceModel, ProviderFailure, ProviderRecord, ProviderTestResult, RoutingConnection } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { QuotaWindow, SubscriptionAccount, SubscriptionModel } from '../src/api/claude-accounts.js';
import { api } from '../src/api/client.js';
import { MODEL_ROUTING_KEY } from '../src/api/model-routing.js';
import * as liveData from '../src/api/provider.js';
import { PROVIDER_STATUS, ProviderInstanceRow } from '../src/components/providers/provider-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { AccountsSection } from '../src/design/product-accounts.js';
import { resolveScenario } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ProvidersSection } from '../src/resources/providers-page.js';
import { providerRowStatus, teamProviderStatusView } from '../src/resources/subscription-detail.js';
import { stripHtmlTags } from './strip-html-tags.js';

vi.mock('../src/fixtures/scenario.js', { spy: true });
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 10, 16, 16);
const HOUR = 3_600_000;
const CLAUDE: SubscriptionAccount = {
  id: 'claude-work',
  vendor: 'claude',
  label: 'Claude subscription — International Design and Engineering Workspace',
  expiresAt: null,
  createdAt: NOW - 30 * HOUR,
  plan: 'Max',
  state: 'ok',
  cooldownUntil: null,
  windows: [],
  lastUsedAt: NOW - 6 * HOUR,
  stepsLast24h: 5,
};
const CLAUDE_MODELS: ModelSourceModel[] = ['opus', 'sonnet', 'haiku'].map((family) => ({
  id: `claude-${family}-5-5`,
  name: `Claude ${family} 5.5`,
  updateRequired: { runtime: 'claude-code', current: '2.0.0', required: '2.1.0' },
}));

function windowOf(name: string, utilization: number, resetsAt: number | null): QuotaWindow {
  return { name, utilization, resetsAt, observedAt: NOW };
}

const unreadQuota = (vendor: SubscriptionAccount['vendor'], state: SubscriptionAccount['state'] = 'ok') =>
  vendor === 'claude' && state !== 'expired' ? '全部模型暂无读数' : '';

function renderAccount(
  account: SubscriptionAccount | null,
  models: ModelSourceModel[] = [],
  providers: ProviderRecord[] = [],
  connections: RoutingConnection[] = providers.map((record) => ({
    id: record.id,
    vendor: 'anthropic',
    kind: 'api-key',
    models: record.models.map((model) => model.id),
    available: true,
  })),
) {
  vi.mocked(resolveScenario).mockReturnValue({
    todos: [],
    now: NOW,
    resources: {
      skills: [],
      mcpServers: [],
      machines: [],
      providers,
      providerSources: [
        {
          runtime: account === null ? 'pi' : account.vendor === 'devin' ? 'devin' : account.vendor === 'antigravity' ? 'antigravity' : 'claude-code',
          installed: true,
          hostname: 'runner',
          ...(providers[0] === undefined ? {} : { provider: providers[0].providerId }),
          models,
        },
      ],
      accounts: {
        subscriptions: account?.vendor === 'claude' ? [account] : [],
        devinSubscriptions: account?.vendor === 'devin' ? [account] : [],
        antigravitySubscriptions: account?.vendor === 'antigravity' ? [account] : [],
        otherAccounts: [],
        machines: [],
        providers: [],
        routing: { connections },
      },
    },
  });
  const html = renderProviderPage(new QueryClient());
  const rowStart = html.lastIndexOf('<', html.indexOf('data-testid="provider-instance"'));
  const footerStart = html.indexOf('data-testid="routing-add-provider"');
  const rowEnd = footerStart > rowStart ? html.lastIndexOf('<div', footerStart) : html.lastIndexOf('<', html.indexOf('data-testid="provider-editor"'));
  return {
    row: html.slice(rowStart, rowEnd),
    detail: html.slice(html.indexOf('data-testid="provider-editor"')),
  };
}

function renderProviderPage(client: QueryClient, locale: 'zh' | 'en' = 'zh') {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, null, createElement(ProvidersSection)),
        }),
      }),
    }),
  );
}

it.each([false, true].flatMap((metadata) =>
  (['pending', 'error', 'success'] as const).map((connectionState) => ({ metadata, connectionState })),
))('renders provider data with metadata=$metadata when connection state is $connectionState', async ({ metadata, connectionState }) => {
  const teamId = 'provider-display-team';
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: true, teamId, userName: 'Test user',
    user: { displayName: 'Test user', avatarUrl: null }, instanceQuery: undefined,
  });
  for (const key of ['claude-subscriptions', 'devin-subscriptions', 'antigravity-subscriptions']) {
    client.setQueryData([key, teamId], []);
  }
  client.setQueryData(['model-sources', teamId], { sources: [] });
  client.setQueryData(['providers', teamId], { providers: [], presets: [], order: null });
  const record = {
    id: 'provider-a', providerId: 'anthropic', label: 'Engineering provider', kind: 'custom',
    baseUrl: 'https://models.example.test/v1', api: 'anthropic-messages', authHeader: true,
    models: [{ id: 'current', name: 'Current' }],
    configurationFingerprint: 'a'.repeat(32),
    ...(metadata ? { createdBy: 'test-user', createdAt: NOW, updatedAt: NOW } : {}),
  };
  const queryKey = [MODEL_ROUTING_KEY, teamId];
  const get = vi.spyOn(api, 'get');
  try {
    renderProviderPage(client);
    const routingQuery = client.getQueryCache().find({ queryKey });
    if (routingQuery === undefined) throw new Error('Connection query was not registered');
    if (connectionState === 'error') {
      const error = new Error('Connection state request failed');
      get.mockRejectedValueOnce(error);
      await expect(routingQuery.fetch()).rejects.toBe(error);
    } else if (connectionState === 'success') {
      get.mockResolvedValueOnce({
        connections: [{ id: record.id, vendor: 'anthropic', kind: 'api-key', models: ['current'], available: true }],
      });
      await routingQuery.fetch();
    }
    expect(client.getQueryState(queryKey)?.status).toBe(connectionState);
    if (connectionState === 'pending') expect(get).not.toHaveBeenCalled();
    else expect(get).toHaveBeenCalledExactlyOnceWith(`/api/teams/${teamId}/model-routing`);
    client.setQueryData(['providers', teamId], { providers: [record], presets: [], order: null });
    const html = renderProviderPage(client);
    expect(html.match(/data-testid="provider-instance"/g)).toHaveLength(1);
    expect(html).toContain('data-instance-id="provider:provider-a"');
    expect(html).toContain('aria-label="Engineering provider 按量计费 未检查"');
    expect(html).not.toContain('data-testid="provider-subtitle"');
    expect(html).toContain('data-testid="provider-editor"');
    expect(html).toContain('data-model-id="current"');
    expect(html).not.toMatch(/data-testid="query-(loading|error)"/);
  } finally {
    client.clear();
  }
});

it('keeps update and last-use text out of the row and shows each fact once in the pane', () => {
  const { row, detail } = renderAccount(CLAUDE, CLAUDE_MODELS);
  expect(row).toContain(CLAUDE.label);
  expect(row).not.toContain('最近使用');
  expect(row).not.toContain('data-testid="provider-subtitle"');
  expect(stripHtmlTags(row)).not.toMatch(/订阅 · \d+ 个模型|更新 Cairn|需要新版 Cairn|最近使用/);
  expect(row).toContain('data-tone="warn"');
  expect(detail.match(/最近使用/g)).toHaveLength(1);
  expect(detail.match(/3 个模型需要新版 Cairn/g)).toHaveLength(1);
  expect(detail).not.toContain('需要更新 Cairn');
});

it('keeps retired models needing an update in the single notice', () => {
  const models: ModelSourceModel[] = [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    {
      id: 'claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      updateRequired: { runtime: 'claude-code', current: '2.0.0', required: '2.1.0' },
    },
    {
      id: 'claude-haiku-5-5',
      name: 'Claude Haiku 5.5',
      liveness: 'dead',
      updateRequired: { runtime: 'claude-code', current: '2.0.0', required: '2.1.0' },
    },
  ];
  const { row, detail } = renderAccount(CLAUDE, models);
  const notices = [...detail.matchAll(/<p[^>]*>[^<]*需要新版 Cairn[^<]*<\/p>/g)];
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[0]).toContain('2 个模型需要新版 Cairn');
  expect(notices[0]?.[0]).toContain('claude-sonnet-5-5');
  expect(notices[0]?.[0]).toContain('claude-haiku-5-5');
  expect(notices[0]?.[0]).not.toContain('claude-opus');
  expect(detail).toContain('data-model-id="claude-haiku-5-5" data-liveness="dead"');
  expect(detail).toContain('已下架');
  expect(row).not.toContain('data-testid="provider-subtitle"');
  expect(stripHtmlTags(row)).not.toMatch(/订阅 · \d+ 个模型|需要新版 Cairn|最近使用/);
});

it.each([null, 'Max', 'InternationalDesignAndEngineeringWorkspaceAnnualSubscriptionPlan'])(
  'lets detail metadata wrap without clipping last use beside Verify for plan %s',
  (plan) => {
    const { detail } = renderAccount({ ...CLAUDE, plan });
    const metadata = detail.match(/<span class="([^"]*wrap-anywhere[^"]*)">(.*?)<\/span><\/div>/);
    expect(metadata).not.toBeNull();
    expect(stripHtmlTags(metadata?.[2] ?? '')).toMatch(/^订阅 · .*最近使用 /);
    expect(metadata?.[1]?.split(' ')).not.toContain('truncate');
    expect(metadata?.[1]?.split(' ')).toContain('wrap-anywhere');
    expect(detail.match(/最近使用/g)).toHaveLength(1);
    expect(detail).toContain('data-testid="subscription-verify"');
  },
);

it.each(['Claude', CLAUDE.label])(
  'lets the name and subtitle block grow beside the fixed quota badge for %s',
  (label) => {
    const { row } = renderAccount({
      ...CLAUDE,
      label,
      windows: [windowOf('seven_day', 0.7, null)],
    });
    const select = row.match(/<button[^>]*class="([^"]+)"/)?.[1];
    expect(select?.split(' ')).toEqual(expect.arrayContaining(['min-w-0', 'flex-1']));
    const content = row.match(
      /<span class="([^"]+)"><span class="flex min-w-0 items-center gap-2">/,
    )?.[1];
    expect(content?.split(' ')).toEqual(
      expect.arrayContaining(['min-w-0', 'flex-1', 'flex-col']),
    );
    const summary = row.match(/data-testid="subscription-quota-summary"[^>]*class="([^"]+)"/)?.[1];
    expect(summary?.split(' ')).toEqual(expect.arrayContaining(['flex-none', 'w-38']));
  },
);

it('shares quota columns so equal percentages keep equal tracks with and without resets', () => {
  const windows = [windowOf('five_hour', 0.7, NOW + 2 * HOUR), windowOf('seven_day', 0.7, null)];
  const { detail } = renderAccount({ ...CLAUDE, windows });
  expect(detail).toContain('grid-cols-[minmax(0,1fr)_minmax(0,1fr)_max-content_max-content]');
  const rows = [...detail.matchAll(/data-testid="subscription-quota-window"[^>]*class="([^"]+)"/g)];
  expect(rows).toHaveLength(windows.length);
  for (const row of rows) {
    expect(row[1]?.split(' ')).toEqual(expect.arrayContaining(['grid', 'col-span-full', 'grid-cols-subgrid']));
  }
  const bars = [...detail.matchAll(/role="progressbar"[^>]*aria-valuenow="(\d+)"[^>]*class="([^"]+)"/g)];
  expect(bars).toHaveLength(windows.length);
  expect(bars.map((bar) => bar[1])).toEqual(['30', '30']);
  expect(bars.map((bar) => bar[2])).toEqual([bars[0]?.[2], bars[0]?.[2]]);
  expect(detail.match(/data-testid="subscription-quota-reset"/g)).toHaveLength(1);
});

it('isolates a long quota name from the untruncated remaining value and reset time', () => {
  const name =
    'seven_day_enterprise_international_design_and_engineering_workspace_sonnet_limit';
  const label =
    'Seven day enterprise international design and engineering workspace sonnet limit';
  const { detail } = renderAccount({
    ...CLAUDE,
    windows: [windowOf(name, 0.93, NOW + 73 * HOUR)],
  });
  const quotaRow = detail.match(/data-testid="subscription-quota-window"[^>]*class="([^"]+)"/);
  expect(quotaRow?.[1]?.split(' ')).toEqual(
    expect.arrayContaining(['grid', 'grid-cols-subgrid', 'items-center']),
  );
  expect(quotaRow?.[1]?.split(' ')).not.toContain('flex-col');
  const heading = detail.match(
    /data-testid="subscription-quota-name"[^>]*title="([^"]+)"[^>]*class="([^"]+)"[^>]*>([^<]+)<\/span>/,
  );
  expect(heading?.[1]).toBe(label);
  expect(heading?.[2]?.split(' ')).toEqual(
    expect.arrayContaining(['min-w-0', 'truncate']),
  );
  expect(heading?.[3]).toBe(label);
  const remaining = detail.match(
    /data-testid="subscription-quota-remaining"[^>]*aria-label="([^"]+)"[^>]*class="([^"]+)"[^>]*>([^<]+)<\/span>/,
  );
  expect(remaining?.[1]).toBe(`${label} 剩 7%`);
  expect(remaining?.[2]?.split(' ')).toEqual(
    expect.arrayContaining(['flex-none', 'whitespace-nowrap']),
  );
  expect(remaining?.[3]).toBe('剩 7%');
  const reset = detail.match(/data-testid="subscription-quota-reset"[^>]*class="([^"]+)"/);
  expect(reset?.[1]?.split(' ')).toEqual(
    expect.arrayContaining(['flex-none', 'whitespace-nowrap']),
  );
  expect(reset?.[1]?.split(' ')).not.toContain('truncate');
});

it.each([
  { utilization: 0.61, percent: '39%', other: [] },
  { utilization: 0.7, percent: '30%', other: [] },
  { utilization: 0.93, percent: '7%', other: [windowOf('five_hour', 0.2, null)] },
].flatMap((reading) => [
  { ...reading, modelState: 'current', models: [{ id: 'current', name: 'Current' }] },
  { ...reading, modelState: 'update required', models: CLAUDE_MODELS },
]).flatMap((scenario) => [CLAUDE.lastUsedAt, null].map((lastUsedAt) => ({ ...scenario, lastUsedAt }))))(
  'C1: matches the $percent quota reading with $modelState model picks and lastUsedAt=$lastUsedAt without adding subtitle metadata',
  ({ utilization, percent, other, models, lastUsedAt }) => {
    const { row, detail } = renderAccount({
      ...CLAUDE,
      lastUsedAt,
      windows: [...other, windowOf('seven_day', utilization, NOW + 73 * HOUR)],
    }, models);
    expect(row).not.toContain('data-testid="provider-subtitle"');
    expect(stripHtmlTags(row)).not.toMatch(/订阅 · \d+ 个模型|更新|新版|最近使用|尚未使用/);
    const badge = row.match(
      /data-testid="subscription-quota-value"[^>]*>([^<]+)<\/span>/,
    )?.[1];
    const remaining = detail.match(
      /data-testid="subscription-quota-remaining"[^>]*aria-label="每周 剩 [^"]+"[^>]*>([^<]+)<\/span>/,
    )?.[1];
    expect(`剩 ${badge}`).toBe(remaining);
    expect(remaining).toBe(`剩 ${percent}`);
    expect(stripHtmlTags(row)).toBe(`${CLAUDE.label}全部模型${badge}`);
    expect(row).not.toMatch(/>5h \d+%/);
    expect(row).toContain(`aria-label="全部模型 剩 ${percent}"`);
    expect(detail).toMatch(/· [^<>]+ 重置<\/span>/);
  },
);

it.each(['five_hour', 'seven_day', 'billing_period', 'monthly_limit'])(
  'uses warning text ink for low %s quota in both the row and detail',
  (name) => {
    const { row, detail } = renderAccount({
      ...CLAUDE,
      windows: [windowOf(name, 0.93, null)],
    });
    for (const [html, testId] of [
      [row, 'subscription-quota-value'],
      [detail, 'subscription-quota-remaining'],
    ]) {
      const classes = html?.match(new RegExp(`data-testid="${testId}"[^>]*class="([^"]+)"`))?.[1];
      expect(classes?.split(' ')).toContain('text-tint-wait-ink');
      expect(classes?.split(' ')).not.toContain('text-(--card-button)');
    }
  },
);

it('shows billing-period quota even when neither a five-hour nor weekly window is reported', () => {
  const { row, detail } = renderAccount({
    ...CLAUDE,
    windows: [windowOf('billing_period', 0.4, null)],
  });
  expect(row).toContain('>60%<');
  expect(row).toContain('aria-label="全部模型 剩 60%"');
  expect(detail).toContain('>计费周期</span>');
  expect(detail).toContain('aria-label="计费周期 剩 60%"');
  expect(detail).toContain('>剩 60%</span>');
  expect(detail).not.toContain('data-testid="subscription-quota-reset"');
});

it.each([
  { name: 'seven_day_sonnet', label: 'Seven day sonnet' },
  { name: 'seven-day-opus', label: 'Seven day opus' },
  { name: 'sevenDayHaiku', label: 'Seven day haiku' },
  {
    name: 'seven_day_enterprise_international_design_and_engineering_workspace_sonnet_limit',
    label: 'Seven day enterprise international design and engineering workspace sonnet limit',
  },
])('keeps the upstream window $name distinct at the same percentage', ({ name, label }) => {
  const { row, detail } = renderAccount({
    ...CLAUDE,
    windows: [windowOf(name, 0.93, null), windowOf('monthly_limit', 0.93, null)],
  });
  const remaining = `${label} 剩 7%`;
  expect(detail).toContain(`title="${label}"`);
  expect(detail).toContain(`>${label}</span>`);
  expect(detail).toContain('>Monthly limit</span>');
  expect(detail).toContain('aria-label="Monthly limit 剩 7%"');
  expect(detail).toContain(`aria-label="${label} 剩余"`);
  expect(detail).toContain('aria-label="Monthly limit 剩余"');
  const badge = row.match(/data-testid="subscription-quota-value"[^>]*>([^<]+)<\/span>/)?.[1];
  expect(badge).toBe('7%');
  const values = [...detail.matchAll(
    /data-testid="subscription-quota-remaining"[^>]*>(剩 \d+%)<\/span>/g,
  )];
  expect(values).toHaveLength(2);
  expect(values.map((value) => value[1])).toEqual([`剩 ${badge}`, `剩 ${badge}`]);
  expect(detail).toContain(`aria-label="${remaining}"`);
  expect(row).toContain('aria-label="全部模型 剩 7%"');
  expect(row).not.toContain('data-testid="provider-subtitle"');
  expect(stripHtmlTags(row)).not.toMatch(/需要新版 Cairn|最近使用/);
});

function pickedModels(
  vendor: SubscriptionAccount['vendor'],
  models: readonly ModelSourceModel[],
): Pick<SubscriptionAccount, 'models'> {
  return vendor === 'antigravity'
    ? { models: models.map(({ id, name }) => ({ id, name })) }
    : {};
}

it.each((['claude', 'antigravity', 'devin'] as const).flatMap((vendor) => [
  { vendor, state: 'cooling', cooldownUntil: null, status: '冷却中' },
  { vendor, state: 'cooling', cooldownUntil: NOW + HOUR, status: '冷却至' },
  { vendor, state: 'exhausted', cooldownUntil: null, status: '额度用尽' },
  { vendor, state: 'exhausted', cooldownUntil: NOW + HOUR, status: '额度用尽' },
  { vendor, state: 'expired', cooldownUntil: null, status: '已过期' },
] as const))(
  'keeps $vendor $state in the row button name without changing its subtitle',
  ({ vendor, state, cooldownUntil, status }) => {
    const { row, detail } = renderAccount(
      { ...CLAUDE, vendor, state, cooldownUntil, ...pickedModels(vendor, CLAUDE_MODELS) },
      CLAUDE_MODELS,
    );
    const detailStatus = detail.match(
      /data-testid="subscription-status"[^>]*><span[^>]*><\/span>([^<]+)<\/span>/,
    )?.[1];
    expect(detailStatus).toContain(status);
    if (state === 'exhausted' && cooldownUntil !== null) expect(detail).toContain('1 小时后恢复');
    if (state === 'expired') expect(detail).toContain('这个订阅已过期');
    const label = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
    expect(label).toContain(detailStatus);
    expect(row).not.toContain('data-testid="provider-subtitle"');
    expect(stripHtmlTags(row)).not.toMatch(/订阅 · \d+ 个模型|需要新版 Cairn|最近使用|冷却|额度用尽|已过期/);
  },
);

it.each((['claude', 'antigravity', 'devin'] as const).flatMap((vendor) => [
  { vendor, state: 'cooling', icon: 'clock-3' },
  { vendor, state: 'exhausted', icon: 'circle-minus' },
  { vendor, state: 'expired', icon: 'circle-x' },
] as const))('distinguishes $vendor $state without color or visible status words', ({ vendor, state, icon }) => {
  for (const models of [[], CLAUDE_MODELS]) {
    const { row } = renderAccount(
      { ...CLAUDE, vendor, state, ...pickedModels(vendor, models) },
      models,
    );
    expect(row).toMatch(new RegExp(`<svg(?=[^>]*aria-hidden="true")[^>]*class="[^"]*lucide-${icon}[^"]*"`));
    expect(stripHtmlTags(row)).toBe(`${CLAUDE.label}${unreadQuota(vendor, state)}`);
  }
});

it('uses existing readable ink only inside provider rows and details', () => {
  const { row, detail } = renderAccount({ ...CLAUDE, windows: [windowOf('seven_day', 0.4, null)] });
  const classes = row.match(/data-testid="subscription-quota-value"[^>]*class="([^"]+)"/)?.[1];
  expect(classes?.split(' ')).toContain('text-foreground');
  expect(detail).toContain('[&amp;_[data-variant=destructive]]:text-foreground');
});

it.each(['claude', 'antigravity', 'devin'] as const)(
  'preserves every base subscription field for %s',
  (vendor) => {
    const models: (ModelSourceModel & SubscriptionModel)[] = [
      { id: 'current-model', name: 'Current model', costTier: 'standard', contextTokens: 200_000 },
      { id: 'retired-model', name: 'Retired model', liveness: 'dead' },
      { id: 'new-model', name: 'New model', updateRequired: { runtime: 'claude-code', current: '2.0', required: '2.1' } },
    ];
    const { row, detail } = renderAccount({
      ...CLAUDE,
      vendor,
      models,
      windows: [windowOf('five_hour', 0.2, NOW + HOUR), windowOf('seven_day', 0.7, NOW + 73 * HOUR), windowOf('billing_period', 0.4, null)],
    }, models);
    expect(row).toContain(CLAUDE.label);
    expect(row).not.toContain('data-testid="provider-subtitle"');
    for (const field of ['Max', '最近使用', '5 小时', '每周', '计费周期', '剩 80%', '剩 30%', '剩 60%', '重置', 'current-model', 'retired-model', 'new-model', '已下架', '1 个模型需要新版 Cairn', '200K', 'provider-more-actions']) {
      expect(detail, `${vendor}: ${field}`).toContain(field);
    }
    expect(detail).toContain('data-liveness="dead"');
    expect(detail).toMatch(/data-testid="subscription-models-summary"[^>]*>3 个 · 已下架 · 1 个模型<\/span>/);
  },
);

it.each(['claude', 'antigravity', 'devin'] as const)(
  'hides quota section when %s reports no windows and omits last 24-hour runs from quota readings',
  (vendor) => {
    const { detail: empty } = renderAccount({ ...CLAUDE, vendor, windows: [], stepsLast24h: 17 });
    expect(empty).not.toContain('data-testid="subscription-quota"');
    expect(empty).not.toContain('Cairn 记录');
    expect(empty).not.toContain('近 24 小时');
    expect(empty).not.toContain('17 次运行');
    const { detail: quota } = renderAccount({ ...CLAUDE, vendor, windows: [windowOf('seven_day', 0.4, null)], stepsLast24h: 17 });
    expect(quota).toContain('订阅额度');
    expect(quota).toContain('剩 60%');
    expect(quota).not.toContain('近 24 小时');
    expect(quota).not.toContain('17 次运行');
  },
);

it.each(['claude', 'antigravity', 'devin'] as const)(
  'names every model warning and healthy status for %s without changing the subtitle',
  (vendor) => {
    const cases: { models: ModelSourceModel[]; labels: string[]; tone: string }[] = [
      { models: [], labels: ['需要处理'], tone: 'warn' },
      { models: [{ id: 'current', name: 'Current' }], labels: ['可用'], tone: 'ok' },
      { models: [{ id: 'retired', name: 'Retired', liveness: 'dead' }], labels: ['已下架', '1 个模型'], tone: 'warn' },
      { models: CLAUDE_MODELS, labels: ['3 个模型需要新版 Cairn'], tone: 'warn' },
      { models: [{ ...CLAUDE_MODELS[0]!, liveness: 'dead' }], labels: ['已下架', '1 个模型', '1 个模型需要新版 Cairn'], tone: 'warn' },
    ];
    for (const { models, labels, tone } of cases) {
      const { row } = renderAccount({ ...CLAUDE, vendor, ...pickedModels(vendor, models) }, models);
      expect(row).toContain(`data-tone="${tone}"`);
      const label = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
      expect(label).toBeDefined();
      expect(label).not.toContain('没有模型');
      for (const reason of labels) expect(label).toContain(reason);
      expect(row).not.toContain('data-testid="provider-subtitle"');
      expect(stripHtmlTags(row)).not.toMatch(/订阅 · \d+ 个模型|更新|新版|最近使用|已下架|可用/);
    }
  },
);

it.each(['anthropic', 'custom-endpoint'])(
  'preserves every base field and names each status for provider %s',
  (providerId) => {
    for (const status of ['healthy', 'retired', 'empty'] as const) {
      const models: ModelSourceModel[] = status === 'empty' ? [] : [{ id: 'model-id', name: 'Model', ...(status === 'retired' ? { liveness: 'dead' as const } : {}) }];
      const record: ProviderRecord = {
        kind: 'custom', providerId, id: 'provider-test', label: 'Engineering provider',
        baseUrl: 'https://models.example.test/v1', api: 'anthropic-messages', authHeader: true,
        compat: {}, configurationFingerprint: 'a'.repeat(32),
        models: models.map(({ id, name }) => ({ id, name })),
        createdBy: 'owner-test', createdAt: NOW, updatedAt: NOW,
      };
      const { row, detail } = renderAccount(null, models, [record]);
      const kind = providerId === 'anthropic' ? 'API key' : '自定义端点';
      expect(row).not.toContain('data-testid="provider-subtitle"');
      expect(row).not.toMatch(/(API key|自定义端点) · \d+ 个模型/);
      expect(row).toContain(`data-tone="${status === 'healthy' ? 'off' : 'warn'}"`);
      const label = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
      expect(label).toBeDefined();
      if (status === 'empty') {
        const glyph = row.match(/data-testid="provider-status-mark"[^>]*aria-label="([^"]*)"/)?.[1];
        expect(glyph).toBe('未检查 · 需要处理');
        expect(label).toBe(`${record.label} ${providerId === 'anthropic' ? '按量计费 ' : ''}${glyph}`);
      } else expect(label).toContain(status === 'healthy' ? '未检查' : '已下架');
      if (status === 'retired') expect(label).toContain('1 个模型');
      for (const field of [record.label, kind, '协议', 'Anthropic Messages', '地址', record.baseUrl, '从上游选择', '全部测试', 'provider-more-actions']) expect(detail).toContain(field);
      if (status !== 'empty') expect(detail).toContain('model-id');
      if (status === 'retired') expect(detail).toMatch(/data-testid="provider-models-summary"[^>]*>1 个 · 已下架 · 1 个模型<\/span>/);
    }
  },
);

it.each((['claude', 'antigravity', 'devin'] as const).flatMap((vendor) => [
  { vendor, state: 'ok', status: ' 需要处理' },
  { vendor, state: 'cooling', status: ' 冷却中' },
  { vendor, state: 'exhausted', status: ' 额度用尽' },
  { vendor, state: 'expired', status: ' 已过期' },
] as const))('does not repeat zero models in the $vendor $state row name', ({ vendor, state, status }) => {
  const { row } = renderAccount({ ...CLAUDE, vendor, state, label: 'Claude' });
  const label = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
  expect(label).toBe(`Claude${status}`);
  expect(stripHtmlTags(row)).toBe(`Claude${unreadQuota(vendor, state)}`);
});

it.each(['claude', 'antigravity', 'devin'] as const)(
  'C1 A3: the zero-model %s warning and row button share one status without repeating the count',
  (vendor) => {
    const { row } = renderAccount({ ...CLAUDE, vendor, label: 'Work subscription' });
    const name = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
    const status = row.match(/data-testid="provider-status-mark"[^>]*aria-label="([^"]*)"/)?.[1];
    expect(status).toBe('需要处理');
    expect(name).toBe(`Work subscription ${status}`);
    expect(row).toContain('data-status="warn"');
    expect(stripHtmlTags(row)).toBe(`Work subscription${unreadQuota(vendor)}`);
  },
);

it.each(['claude', 'antigravity', 'devin'] as const)(
  'C1: the %s model update warning uses the same wording in the glyph and button',
  (vendor) => {
    const { row } = renderAccount(
      { ...CLAUDE, vendor, ...pickedModels(vendor, CLAUDE_MODELS) },
      CLAUDE_MODELS,
    );
    const name = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
    const status = row.match(/data-testid="provider-status-mark"[^>]*aria-label="([^"]*)"/)?.[1];
    expect(status).toBe('3 个模型需要新版 Cairn');
    expect(name).toContain(status);
  },
);

it('does not inherit Runner models for an Antigravity subscription with no picked models', () => {
  const { row, detail } = renderAccount({ ...CLAUDE, vendor: 'antigravity' }, CLAUDE_MODELS);
  expect(row).not.toContain('data-testid="provider-subtitle"');
  expect(row).toContain('data-tone="warn"');
  expect(row.match(/data-testid="provider-status-mark"[^>]*aria-label="([^"]*)"/)?.[1]).toBe(
    '需要处理',
  );
  expect(detail).not.toContain('claude-opus-5-5');
});

function renderRow(props: ComponentProps<typeof ProviderInstanceRow>) {
  return renderToStaticMarkup(createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(ProviderInstanceRow, props),
  }));
}

it('keeps the visible version in the accessible row name without adding status text nodes', () => {
  const row = renderRow({
    item: { id: 'versioned', name: 'Versioned provider', Mark: () => null, version: '1.2.3', statusLabel: 'Available', tone: 'ok', statusGlyph: 'ok' },
    selected: false,
    onSelect: () => undefined,
  });
  expect(row).toContain('aria-label="Versioned provider v1.2.3 Available"');
  expect(stripHtmlTags(row)).toBe('Versioned providerv1.2.3');
});

it.each([false, true])('keeps off row text at full opacity when selected=%s', (selected) => {
  const row = renderRow({
    item: { id: 'cooling', name: 'Cooling subscription', Mark: () => null, statusLabel: 'Cooling', tone: 'off', statusGlyph: 'cooling' },
    selected,
    onSelect: () => undefined,
  });
  const classes = row.match(/<button\b[^>]*class="([^"]+)"/)?.[1]?.split(' ');
  expect(classes?.filter((token) => /^opacity-/.test(token))).toEqual([]);
});

it('renders the right-side status mark and aside inside the selectable button so right-side clicks select the row', () => {
  const row = renderRow({
    item: {
      id: 'right-click',
      name: 'Right click provider',
      Mark: () => null,
      statusLabel: 'Needs attention',
      tone: 'warn',
      statusGlyph: 'warn',
      aside: createElement('span', { 'data-testid': 'aside-chip' }, '90%'),
    },
    selected: false,
    onSelect: () => undefined,
  });
  const buttonInner = row.match(/<button\b[^>]*>([\s\S]*?)<\/button>/)?.[1] ?? '';
  expect(buttonInner).toContain('data-testid="provider-status-mark"');
  expect(buttonInner).toContain('data-testid="aside-chip"');
});

it.each([
  { providerId: 'anthropic', authHeader: true, available: false, label: '填写 API key', tone: 'warn' },
  { providerId: 'github-copilot', authHeader: true, available: false, label: '未登录', tone: 'warn' },
  { providerId: 'openai-codex', authHeader: true, available: false, label: '未登录', tone: 'warn' },
  { providerId: 'anthropic', authHeader: true, available: true, label: '未检查', tone: 'off' },
  { providerId: 'custom-endpoint', authHeader: false, available: undefined, label: '未检查', tone: 'off' },
  { providerId: 'anthropic', authHeader: false, available: undefined, label: '未检查', tone: 'off' },
  { providerId: 'anthropic', authHeader: false, available: true, label: '未检查', tone: 'off' },
  { providerId: 'anthropic', authHeader: true, available: undefined, label: '未检查', tone: 'off' },
])('announces $label for $providerId with connection availability $available', ({ providerId, authHeader, available, label, tone }) => {
  const record: ProviderRecord = {
    kind: 'custom', providerId, id: 'connection-state', label: 'Engineering provider',
    baseUrl: 'https://models.example.test/v1', api: 'anthropic-messages', authHeader,
    compat: {}, configurationFingerprint: 'a'.repeat(32),
    models: [{ id: 'current-model', name: 'Current model' }],
    createdBy: 'owner-test', createdAt: NOW, updatedAt: NOW,
  };
  const connections: RoutingConnection[] = available === undefined ? [] : [{
    id: record.id, vendor: 'anthropic', kind: 'api-key', models: ['current-model'], available,
  }];
  const { row } = renderAccount(null, record.models, [record], connections);
  const name = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
  expect(name).toContain(label);
  if (tone !== 'ok') expect(name).not.toContain('可用');
  expect(row).toContain(`data-tone="${tone}"`);
  expect(row).not.toContain('data-testid="provider-subtitle"');
  expect(stripHtmlTags(row)).not.toMatch(/更新|新版|最近使用|填写|未登录|可用|未检查/);
});

it.each([
  { failure: 'auth', label: 'API key 无效' },
  { failure: 'network', label: '无法连接' },
  { failure: 'timeout', label: '超时' },
  { failure: 'rate-limit', label: '限流' },
  { failure: 'not-found', label: '模型不存在' },
  { failure: 'upstream', label: '上游出错' },
  { failure: 'invalid', label: '响应异常' },
  { failure: 'no-model', label: '没有模型' },
  { failure: null, label: '无法连接服务商' },
] satisfies { failure: ProviderFailure | null; label: string }[])(
  'does not announce availability after a $failure connection test',
  ({ failure, label }) => {
    const record = {
      kind: 'custom', providerId: 'anthropic', id: 'tested-provider', label: 'Engineering provider',
      baseUrl: 'https://models.example.test/v1', api: 'anthropic-messages', authHeader: true,
      compat: {}, configurationFingerprint: 'a'.repeat(32),
      models: [{ id: 'current', name: 'Current' }],
      createdBy: 'owner-test', createdAt: NOW, updatedAt: NOW,
    } satisfies ProviderRecord;
    const result: ProviderTestResult = {
      status: 'failed', failure, reason: 'Internal diagnostic', detail: null, httpStatus: null, latencyMs: null,
    };
    const t = (key: string) => key;
    const connections: RoutingConnection[] = [{
      id: record.id, vendor: 'anthropic', kind: 'api-key', models: ['current'], available: true,
    }];
    const fingerprint = record.configurationFingerprint;
    const check = { [fingerprint]: { current: result } };
    const passed = { ...result, status: 'ok' as const, failure: null };
    const passedCheck = { [fingerprint]: { current: passed } };
    const { configurationFingerprint: _, ...legacy } = record;
    expect(teamProviderStatusView(legacy, connections, {
      ...passedCheck,
      undefined: { current: passed },
    }, t)).toMatchObject({ tone: 'off', label: '未检查' });
    const status = providerRowStatus(teamProviderStatusView(record, connections, check, t), record.models, t);
    expect(status).toMatchObject({ tone: 'fail', statusLabel: label });
    expect(status.statusLabel).not.toMatch(/可用|Internal diagnostic/);
    const oauth = teamProviderStatusView({ ...record, providerId: 'openai-codex' }, connections, check, t);
    expect(oauth.label).toBe(failure === 'auth' ? '未登录' : label);
    const staleRouting = teamProviderStatusView(record, [{ ...connections[0]!, available: false }], passedCheck, t);
    expect(staleRouting.tone).toBe('ok');
    const passedView = teamProviderStatusView(record, connections, passedCheck, t);
    expect(providerRowStatus(passedView, record.models, t)).toMatchObject({ tone: 'ok', statusLabel: '可用' });
    expect(providerRowStatus(passedView, [], t).statusLabel).toBe('需要处理');
    expect(teamProviderStatusView(record, [], passedCheck, t).tone).toBe('ok');
    expect(teamProviderStatusView(record, connections, { ['b'.repeat(32)]: { current: result } }, t).tone).toBe('off');
    expect(teamProviderStatusView(record, connections, { [fingerprint]: { removed: result } }, t).tone).toBe('off');
    expect(teamProviderStatusView(record, [{ ...connections[0]!, id: 'unrelated' }], undefined, t)).toMatchObject({ tone: 'off', label: '未检查' });
    const mixed = { ...record, models: [...record.models, { id: 'second', name: 'Second model' }] };
    expect(teamProviderStatusView(mixed, connections, {
      [fingerprint]: { current: result, second: passed },
    }, t)).toMatchObject({ tone: 'fail', label });
  },
);

it('does not announce availability for a subscription without a token', () => {
  const models = [{ id: 'current', name: 'Current' }];
  const { row, detail } = renderAccount(
    { ...CLAUDE, vendor: 'antigravity', hasToken: false, models },
    models,
  );
  expect(row).toContain('data-tone="warn"');
  expect(row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('未登录');
  expect(row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).not.toContain('可用');
  expect(detail).toMatch(/data-testid="subscription-status"[^>]*><span[^>]*><\/span>未登录/);
});

it('announces availability for a host-login Antigravity subscription only when its bound Runner is signed in', () => {
  const ready = renderAccount(
    { ...CLAUDE, vendor: 'antigravity', hasToken: false, runnerLogin: 'ok', runnerModels: [{ id: 'current', name: 'Current' }] },
    [],
  );
  expect(ready.row).toContain('data-tone="ok"');
  expect(ready.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('可用');
  expect(ready.detail).not.toContain('data-testid="subscription-status"');

  const signedOut = renderAccount(
    { ...CLAUDE, vendor: 'antigravity', hasToken: false, runnerLogin: 'missing_local_login', runnerModels: [] },
    [{ id: 'other-runner-model', name: 'Other runner model' }],
  );
  expect(signedOut.row).toContain('data-tone="warn"');
  expect(signedOut.row).not.toContain('data-testid="provider-subtitle"');
  expect(signedOut.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('执行机未登录');
  expect(signedOut.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).not.toContain('可用');
  expect(signedOut.detail).toMatch(/data-testid="subscription-status"[^>]*><span[^>]*><\/span>执行机未登录/);

  const offline = renderAccount(
    { ...CLAUDE, vendor: 'antigravity', hasToken: false, runnerLogin: 'unavailable', runnerOffline: true, runnerModels: [] },
    [{ id: 'other-runner-model', name: 'Other runner model' }],
  );
  expect(offline.row).toContain('data-tone="warn"');
  expect(offline.row).not.toContain('data-testid="provider-subtitle"');
  expect(offline.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('执行机离线');
  expect(offline.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).not.toContain('可用');
  expect(offline.detail).toMatch(/data-testid="subscription-status"[^>]*><span[^>]*><\/span>执行机离线/);
});

it('summarizes online runner availability cleanly without half-signed-in wording', () => {
  const oneSignedIn = renderAccount(
    {
      ...CLAUDE,
      vendor: 'antigravity',
      hasToken: false,
      runnerId: 'm-mac',
      runnerName: 'studioMac',
      runnerLogin: 'ok',
      runnerModels: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
      runnerLogins: [
        { runnerId: 'm-mini', name: 'Studio-Mac-mini', online: true, status: 'missing_local_login' as const },
        { runnerId: 'm-mac', name: 'studioMac', online: true, status: 'ok' as const },
      ],
    },
    [],
  );
  expect(oneSignedIn.row).toContain('data-tone="ok"');
  expect(oneSignedIn.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('仅在 studioMac 可用');
  expect(oneSignedIn.detail).toMatch(/data-testid="subscription-status"[^>]*><span[^>]*><\/span>仅在 studioMac 可用/);
  expect(oneSignedIn.detail).not.toContain('未登录');

  const bothSignedIn = renderAccount(
    {
      ...CLAUDE,
      vendor: 'antigravity',
      hasToken: false,
      runnerId: 'm-mac',
      runnerName: 'studioMac',
      runnerLogin: 'ok',
      runnerModels: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
      runnerLogins: [
        { runnerId: 'm-mini', name: 'Studio-Mac-mini', online: true, status: 'ok' as const },
        { runnerId: 'm-mac', name: 'studioMac', online: true, status: 'ok' as const },
      ],
    },
    [],
  );
  expect(bothSignedIn.row).toContain('data-tone="ok"');
  expect(bothSignedIn.detail).not.toContain('data-testid="subscription-status"');

  const noneSignedIn = renderAccount(
    {
      ...CLAUDE,
      vendor: 'antigravity',
      hasToken: false,
      runnerId: 'm-mini',
      runnerName: 'Studio-Mac-mini',
      runnerLogin: 'missing_local_login',
      runnerModels: [],
      runnerLogins: [
        { runnerId: 'm-mini', name: 'Studio-Mac-mini', online: true, status: 'missing_local_login' as const },
        { runnerId: 'm-mac', name: 'studioMac', online: true, status: 'missing_local_login' as const },
      ],
    },
    [],
  );
  expect(noneSignedIn.row).toContain('data-tone="warn"');
  expect(noneSignedIn.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('Studio-Mac-mini 未登录');
  expect(noneSignedIn.row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).not.toContain('可用');
  expect(noneSignedIn.detail).toMatch(/data-testid="subscription-status"[^>]*><span[^>]*><\/span>Studio-Mac-mini 未登录/);

  const allOffline = renderAccount(
    {
      ...CLAUDE,
      vendor: 'antigravity',
      hasToken: false,
      runnerId: 'm-mini',
      runnerName: 'Studio-Mac-mini',
      runnerLogin: 'unavailable',
      runnerOffline: true,
      runnerModels: [],
      runnerLogins: [
        { runnerId: 'm-mini', name: 'Studio-Mac-mini', online: false, status: 'unavailable' as const },
        { runnerId: 'm-mac', name: 'studioMac', online: false, status: 'unavailable' as const },
      ],
    },
    [],
  );
  expect(allOffline.row).toContain('data-tone="warn"');
  expect(allOffline.detail).toMatch(/data-testid="subscription-status"[^>]*><span[^>]*><\/span>执行机 Studio-Mac-mini 离线/);
});

it.each([
  { label: 'Work', state: 'cooling', icon: 'clock-3' },
  { label: 'Old laptop', state: 'expired', icon: 'circle-x' },
] as const)('shares the $state glyph between the specimen and live list', ({ label, state, icon }) => {
  const specimen = renderToStaticMarkup(createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(TooltipProvider, null, createElement(AccountsSection)),
  }));
  const row = specimen.match(new RegExp(`<div[^>]*data-testid="provider-instance"[^>]*>[\\s\\S]*?title="${label}"[\\s\\S]*?data-testid="provider-status-mark"[\\s\\S]*?</svg>`))?.[0];
  expect(row).toBeDefined();
  const start = row?.lastIndexOf('data-testid="provider-instance"') ?? 0;
  expect(row?.slice(start)).toContain(`lucide-${icon}`);
  expect(renderAccount({ ...CLAUDE, state }).row).toContain(`lucide-${icon}`);
});

it('A3: the status table assigns every status a unique glyph and accessible name', () => {
  const entries = Object.values(PROVIDER_STATUS);
  expect(Object.keys(PROVIDER_STATUS).sort()).toEqual(['cooling', 'exhausted', 'expired', 'fail', 'off', 'ok', 'warn']);
  expect(new Set(entries.map(({ Icon }) => Icon)).size).toBe(entries.length);
  expect(new Set(entries.map(({ label }) => label)).size).toBe(entries.length);
});

it('A3: gives every actionable row status a unique glyph without relying on color', () => {
  const rows = [
    ...(['warn', 'fail'] as const).map((tone) => renderRow({
      item: { id: tone, name: tone, Mark: () => null, statusLabel: tone, tone, statusGlyph: tone },
      selected: false,
      onSelect: () => undefined,
    })),

    ...(['cooling', 'exhausted', 'expired'] as const).map((state) =>
      renderAccount({ ...CLAUDE, state }, [{ id: 'current', name: 'Current' }]).row),
  ];
  const glyphs = rows.map((row) => row.match(/data-testid="provider-status-mark"[\s\S]*?<svg[^>]*class="([^"]+)"/)?.[1]
    ?.split(' ').find((name) => name.startsWith('lucide-')));
  expect(glyphs).not.toContain(undefined);
  expect(new Set(glyphs).size, JSON.stringify(glyphs)).toBe(rows.length);
  for (const idle of ['ok', 'off'] as const) {
    const html = renderRow({
      item: { id: idle, name: idle, Mark: () => null, statusLabel: idle, tone: idle, statusGlyph: idle },
      selected: false,
      onSelect: () => undefined,
    });
    expect(html).not.toContain('data-testid="provider-status-mark"');
  }
});

it('leaves Devin without a balance badge or fallback quota section', () => {
  const { row, detail } = renderAccount({
    ...CLAUDE,
    id: 'devin-work',
    vendor: 'devin',
    label: 'Devin',
  });
  expect(row).not.toContain('data-testid="provider-subtitle"');
  expect(row).not.toContain('subscription-quota-summary');
  expect(detail).not.toContain('data-testid="subscription-quota"');
  expect(detail).not.toContain('Cairn 记录');
  expect(detail).not.toContain('role="progressbar"');
});

it('renders Antigravity quota pools and hides quota section without them', () => {
  const withWindows = renderAccount({
    ...CLAUDE,
    id: 'agy-work',
    vendor: 'antigravity',
    label: 'Antigravity',
    hasToken: true,
    windows: [
      windowOf('gemini-5h', 0.12, NOW + 2 * HOUR),
      windowOf('gemini-weekly', 0.05, NOW + 48 * HOUR),
      windowOf('3p-5h', 0, null),
      windowOf('3p-weekly', 0.35, NOW + 72 * HOUR),
    ],
  });
  const pools = [...withWindows.row.matchAll(
    /data-testid="subscription-quota-pool" data-pool="([^"]+)" role="img" aria-label="([^"]+)"/g,
  )].map((match) => [match[1], match[2]]);
  expect(pools).toEqual([['gemini', 'Gemini 剩 95%'], ['3p', 'Claude / GPT 剩 65%']]);
  expect(withWindows.detail).toContain('Gemini · 5 小时');
  expect(withWindows.detail).toContain('Gemini · 每周');
  expect(withWindows.detail).toContain('Claude / GPT · 5 小时');
  expect(withWindows.detail).toContain('Claude / GPT · 每周');
  expect(withWindows.detail).toContain('订阅额度');

  const withoutWindows = renderAccount({
    ...CLAUDE,
    id: 'agy-empty',
    vendor: 'antigravity',
    label: 'Antigravity',
    hasToken: true,
    windows: [],
  });
  expect(withoutWindows.detail).not.toContain('data-testid="subscription-quota"');
  expect(withoutWindows.detail).not.toContain('Cairn 记录');
  expect(withoutWindows.row).not.toContain('subscription-quota-summary');
});

const AGY = { ...CLAUDE, id: 'agy-host', vendor: 'antigravity', label: 'Antigravity', hasToken: false, runnerLogin: 'ok' } as const;
const AGY_MODELS: ModelSourceModel[] = [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }];
const agyModels = pickedModels('antigravity', AGY_MODELS);

it('reads each pool weekly and turns an exhausted five-hour window into its recovery time', () => {
  const { row } = renderAccount({
    ...AGY,
    ...agyModels,
    windows: [
      windowOf('gemini-5h', 0.68, NOW + 2 * HOUR),
      windowOf('gemini-weekly', 0.18, NOW + 48 * HOUR),
      windowOf('3p-5h', 1, NOW + 2 * HOUR),
      windowOf('3p-weekly', 0.5, NOW + 72 * HOUR),
    ],
  }, AGY_MODELS);
  const values = [...row.matchAll(/data-testid="subscription-quota-value"[^>]*>([^<]+)</g)].map((m) => m[1]);
  expect(values).toEqual(['82%', '18:00 恢复']);
  expect(row).not.toContain('data-testid="provider-status-mark"');
  expect(row).toContain('data-testid="provider-status-slot"');
});

it.each([
  { name: 'two Antigravity pools', account: { ...AGY, ...agyModels }, windows: [
    windowOf('gemini-weekly', 1, NOW + 40 * HOUR), windowOf('3p-5h', 1, NOW + 2 * HOUR),
  ], values: ['11/18 恢复', '18:00 恢复'] },
  { name: 'the single Claude pool', account: CLAUDE, windows: [
    windowOf('five_hour', 1, NOW + 2 * HOUR), windowOf('seven_day', 0.69, NOW + 50 * HOUR),
  ], values: ['18:00 恢复'] },
])('shows the exhausted mark only when every pool of $name is out', ({ account, windows, values }) => {
  const { row } = renderAccount({ ...account, windows }, AGY_MODELS);
  const shown = [...row.matchAll(/data-testid="subscription-quota-value"[^>]*>([^<]+)</g)].map((m) => m[1]);
  expect(shown).toEqual(values);
  expect(row).toContain('data-status="exhausted"');
  expect(row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toContain('额度用尽');
});

it.each([
  { name: 'runner offline', patch: { runnerOffline: true } },
  { name: 'runner signed out', patch: { runnerLogin: 'missing_local_login' } },
] as const)('keeps the $name warning when every pool is out', ({ patch }) => {
  const { row } = renderAccount({
    ...AGY,
    ...agyModels,
    ...patch,
    windows: [windowOf('gemini-weekly', 1, NOW + 40 * HOUR), windowOf('3p-5h', 1, NOW + 2 * HOUR)],
  }, AGY_MODELS);
  expect(row).toContain('data-status="warn"');
  expect(row).not.toContain('data-status="exhausted"');
});

it.each([
  { name: 'Claude', account: CLAUDE, pools: ['all'] },
  { name: 'host Antigravity', account: { ...AGY, ...agyModels }, pools: ['gemini', '3p'] },
])('says an unread $name reading is unknown, not zero, and keeps the final row shape', ({ account, pools }) => {
  const { row } = renderAccount({ ...account, windows: [] });
  expect(row).toContain('data-state="unknown"');
  expect([...row.matchAll(/data-pool="([^"]+)"/g)].map((m) => m[1])).toEqual(pools);
  expect(row).not.toMatch(/>0%</);
  expect(row.match(/>暂无读数</g)).toHaveLength(pools.length);
});

it('names an unread reading in English as a missing reading, not as none left', () => {
  renderAccount({ ...CLAUDE, windows: [] });
  const html = renderProviderPage(new QueryClient(), 'en');
  expect(html.match(/data-testid="subscription-quota-value"[^>]*>([^<]+)</)?.[1]).toBe('No reading');
  expect(html).toContain('aria-label="All models No reading"');
});

it.each([
  { name: 'disabled', patch: { enabled: false } },
  { name: 'expired', patch: { state: 'expired' } },
] as const)('leaves a $name subscription without a quota summary, with or without stored windows', ({ patch }) => {
  const stored = [windowOf('five_hour', 1, NOW + 2 * HOUR), windowOf('seven_day', 0.46, NOW + 50 * HOUR)];
  for (const windows of [[], stored]) {
    const { row } = renderAccount({ ...CLAUDE, ...patch, windows });
    expect(row).not.toContain('subscription-quota-summary');
    expect(row).not.toContain('data-status="exhausted"');
  }
});
