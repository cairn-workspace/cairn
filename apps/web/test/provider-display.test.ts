import type { ModelSourceModel, ProviderFailure, ProviderRecord, ProviderTestResult, RoutingConnection } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { MODEL_ROUTING_KEY } from '../src/api/model-routing.js';
import * as liveData from '../src/api/provider.js';
import { PROVIDER_STATUS, ProviderInstanceRow } from '../src/components/providers/provider-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { resolveScenario } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ProvidersSection } from '../src/resources/providers-page.js';
import { providerRowStatus, teamProviderStatusView } from '../src/resources/subscription-detail.js';
import { stripHtmlTags } from './strip-html-tags.js';

vi.mock('../src/fixtures/scenario.js', { spy: true });
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 10, 16, 16);

function renderProvider(
  models: ModelSourceModel[],
  providers: ProviderRecord[],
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
          runtime: 'pi',
          installed: true,
          hostname: 'runner',
          ...(providers[0] === undefined ? {} : { provider: providers[0].providerId }),
          models,
        },
      ],
      accounts: { routing: { connections } },
    },
  });
  const html = renderProviderPage(
    new QueryClient(),
    'zh',
    providers[0] === undefined ? undefined : `provider:${providers[0].id}`,
  );
  const rowStart = html.lastIndexOf('<', html.indexOf('data-instance-id="provider:'));
  const footerStart = html.indexOf('data-testid="routing-add-provider"');
  const rowEnd = footerStart > rowStart ? html.lastIndexOf('<div', footerStart) : html.lastIndexOf('<', html.indexOf('data-testid="provider-editor"'));
  return {
    row: html.slice(rowStart, rowEnd),
    detail: html.slice(html.indexOf('data-testid="provider-editor"')),
  };
}

function renderProviderPage(client: QueryClient, locale: 'zh' | 'en' = 'zh', item?: string) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MemoryRouter, {
          initialEntries: [item === undefined ? '/' : `/?item=${item}`],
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
  client.setQueryData(['machines', teamId], []);
  client.setQueryData(['server-accounts', teamId], null);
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
    const html = renderProviderPage(client, 'zh', `provider:${record.id}`);
    expect(html.match(/data-instance-id="provider:/g)).toHaveLength(1);
    expect(html).toContain('data-instance-id="provider:provider-a"');
    expect(html).toContain('aria-label="Engineering provider API key 未检查"');
    expect(html).not.toContain('data-testid="provider-subtitle"');
    expect(html).toContain('data-testid="provider-editor"');
    expect(html).toContain('data-model-id="current"');
    expect(html).not.toMatch(/data-testid="query-(loading|error)"/);
  } finally {
    client.clear();
  }
});

it('a failed providers fetch beside loaded subscription accounts still says so, with a retry', async () => {
  const teamId = 'provider-error-team';
  // retryOnMount off: the render shows the settled failure instead of an optimistic refetch.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false, gcTime: Infinity } },
  });
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: true, teamId, userName: 'Test user',
    user: { displayName: 'Test user', avatarUrl: null }, instanceQuery: undefined,
  });
  client.setQueryData(['machines', teamId], []);
  client.setQueryData(['server-accounts', teamId], {
    claude: {
      activeAccountId: 'claude-1',
      accounts: [{ id: 'claude-1', label: 'owner@example.com', state: 'signed-in', paused: false }],
    },
  });
  client.setQueryData(['model-sources', teamId], { sources: [] });
  const error = new Error('Providers request failed');
  try {
    await expect(
      client.fetchQuery({ queryKey: ['providers', teamId], queryFn: () => Promise.reject(error) }),
    ).rejects.toBe(error);
    const html = renderProviderPage(client);
    expect(html).toContain('data-instance-id="account:claude"');
    const alert = html.slice(html.indexOf('data-testid="providers-partial-error"'));
    expect(html).toContain('data-testid="providers-partial-error"');
    expect(stripHtmlTags(alert)).toMatch(/^[^<]*服务商未能加载\s*重试/);
  } finally {
    client.clear();
  }
});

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
      const { row, detail } = renderProvider(models, [record]);
      const kind = providerId === 'anthropic' ? 'API key' : '自定义端点';
      expect(row).not.toContain('data-testid="provider-subtitle"');
      expect(row).not.toMatch(/(API key|自定义端点) · \d+ 个模型/);
      expect(row).toContain(`data-tone="${status === 'healthy' ? 'off' : 'warn'}"`);
      const label = row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1];
      expect(label).toBeDefined();
      if (status === 'empty') {
        const glyph = row.match(/data-testid="provider-status-mark"[^>]*aria-label="([^"]*)"/)?.[1];
        expect(glyph).toBe('未检查 · 需要处理');
        expect(label).toBe(`${record.label} ${kind} ${glyph}`);
      } else expect(label).toContain(status === 'healthy' ? '未检查' : '已下架');
      if (status === 'retired') expect(label).toContain('1 个模型');
      for (const field of [record.label, kind, '连接设置', 'Anthropic Messages · models.example.test', '从上游选择', '全部测试', 'provider-more-actions']) expect(detail).toContain(field);
      if (status !== 'empty') expect(detail).toContain('model-id');
      if (status === 'retired') expect(detail).toMatch(/data-testid="provider-models-summary"[^>]*>1 个 · 已下架 · 1 个模型<\/span>/);
    }
  },
);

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
  const { row } = renderProvider(record.models, [record], connections);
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
    ...(['cooling', 'exhausted', 'expired'] as const).map((glyph) => renderRow({
      item: { id: glyph, name: glyph, Mark: () => null, statusLabel: glyph, tone: 'off', statusGlyph: glyph },
      selected: false,
      onSelect: () => undefined,
    })),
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
