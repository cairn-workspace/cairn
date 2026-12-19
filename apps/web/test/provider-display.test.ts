import type { ModelSourceModel, ProviderFailure, ProviderRecord, ProviderTestResult, RoutingConnection } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { MODEL_ROUTING_KEY } from '../src/api/model-routing.js';
import * as liveData from '../src/api/provider.js';
import { ProviderInstanceRow } from '../src/components/providers/provider-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { resolveScenario } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ProvidersSection } from '../src/resources/providers-page.js';
import { teamProviderStatusView } from '../src/resources/subscription-detail.js';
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
    expect(html).toContain('aria-label="Engineering provider"');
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
  'preserves every base field and shows the typed address for provider %s',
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
      expect(row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toBe(record.label);
      expect(row).not.toContain('data-tone=');
      for (const field of [record.label, kind, '从上游选择', '全部测试', 'provider-more-actions']) expect(detail).toContain(field);
      expect(detail).not.toContain('连接设置');
      expect(detail).toContain('data-testid="provider-endpoint"');
      expect(detail).toContain('Anthropic Messages');
      expect(detail).toContain('value="https://models.example.test/v1"');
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

it('names a list row by the provider alone, with no status in its text or accessible name', () => {
  const row = renderRow({
    item: { id: 'named', name: 'Named provider', Mark: () => null },
    selected: false,
    onSelect: () => undefined,
  });
  expect(row).toContain('aria-label="Named provider"');
  expect(stripHtmlTags(row)).toBe('Named provider');
  expect(row).not.toContain('data-tone=');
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
])('derives $label for $providerId with connection availability $available and keeps it off the list row', ({ providerId, authHeader, available, label, tone }) => {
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
  expect(teamProviderStatusView(record, connections, undefined, (key) => key)).toMatchObject({ label, tone });
  const { row } = renderProvider(record.models, [record], connections);
  expect(row.match(/<button\b[^>]*aria-label="([^"]*)"/)?.[1]).toBe('Engineering provider');
  expect(stripHtmlTags(row)).not.toMatch(/更新|新版|最近使用|填写|未登录|可用|未检查/);
});

it.each([
  { failure: 'auth', attention: 'API key 无效' },
  { failure: 'network', attention: '无法连接' },
  { failure: null, attention: '无法连接服务商' },
  { failure: 'not-found', attention: null },
  { failure: 'no-model', attention: null },
  { failure: 'rate-limit', attention: null },
  { failure: 'timeout', attention: null },
  { failure: 'upstream', attention: null },
  { failure: 'invalid', attention: null },
] satisfies { failure: ProviderFailure | null; attention: string | null }[])(
  'names a $failure failure in the detail head only when it is the provider, not one model',
  ({ failure, attention }) => {
    const record = {
      kind: 'custom', providerId: 'anthropic', id: 'tested-provider', label: 'Engineering provider',
      baseUrl: 'https://models.example.test/v1', api: 'anthropic-messages', authHeader: true,
      compat: {}, configurationFingerprint: 'a'.repeat(32),
      models: [{ id: 'current', name: 'Current' }],
      createdBy: 'owner-test', createdAt: NOW, updatedAt: NOW,
    } satisfies ProviderRecord;
    const failed: ProviderTestResult = {
      status: 'failed', failure, reason: null, detail: null, httpStatus: null, latencyMs: null,
    };
    const connections: RoutingConnection[] = [{
      id: record.id, vendor: 'anthropic', kind: 'api-key', models: ['current'], available: true,
    }];
    const check = { [record.configurationFingerprint]: { current: failed } };
    expect(teamProviderStatusView(record, connections, check, (key) => key).attention).toBe(attention);
    const keyless = teamProviderStatusView(record, [{ ...connections[0]!, available: false }], undefined, (key) => key);
    expect(keyless.attention).toBe('填写 API key');
    expect(teamProviderStatusView(record, connections, undefined, (key) => key).attention).toBeNull();
  },
);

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
    const status = teamProviderStatusView(record, connections, check, t);
    expect(status).toMatchObject({ tone: 'fail', label });
    expect(status.label).not.toMatch(/可用|Internal diagnostic/);
    const oauth = teamProviderStatusView({ ...record, providerId: 'openai-codex' }, connections, check, t);
    expect(oauth.label).toBe(failure === 'auth' ? '未登录' : label);
    const staleRouting = teamProviderStatusView(record, [{ ...connections[0]!, available: false }], passedCheck, t);
    expect(staleRouting.tone).toBe('ok');
    expect(teamProviderStatusView(record, connections, passedCheck, t)).toMatchObject({ tone: 'ok', label: null });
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


it('lists OpenCode Go under 订阅 with no connection details, since its protocol and address are fixed', () => {
  const record: ProviderRecord = {
    kind: 'custom', providerId: 'opencode-go', id: 'go', label: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1', api: 'openai-completions', authHeader: false,
    compat: {}, configurationFingerprint: 'a'.repeat(32),
    models: [{ id: 'iceman-contributor-free', name: 'Iceman' }],
    createdBy: 'owner-test', createdAt: NOW, updatedAt: NOW,
  };
  const { detail } = renderProvider(record.models, [record]);
  const page = renderProviderPage(new QueryClient(), 'zh', 'provider:go');
  const lead = /data-testid="provider-list-lead"[\s\S]*?<\/div><\/div><\/div>/.exec(page)?.[0] ?? '';
  expect(page).toMatch(/<p class="[^"]*">订阅<\/p><div data-testid="provider-list-lead"/);
  expect(lead).toContain('data-instance-id="provider:go"');
  expect(page).not.toMatch(/<p class="[^"]*">API key<\/p>/);
  expect(stripHtmlTags(/data-testid="provider-kind"[^>]*>([\s\S]*?)<\/span><\/span>/.exec(detail)?.[1] ?? '')).toBe('API key 保存在服务器上');
  for (const gone of ['provider-endpoint', 'provider-protocol', '连接设置', 'opencode.ai/inference']) {
    expect(detail).not.toContain(gone);
  }
});

it('keeps the address of a preset that was pointed somewhere other than its own', () => {
  const record: ProviderRecord = {
    kind: 'custom', providerId: 'anthropic', id: 'relay', label: 'Anthropic',
    baseUrl: 'https://relay.example.test/v1', api: 'anthropic-messages', authHeader: false,
    compat: {}, configurationFingerprint: 'a'.repeat(32),
    models: [{ id: 'm', name: 'M' }],
    createdBy: 'owner-test', createdAt: NOW, updatedAt: NOW,
  };
  expect(renderProvider(record.models, [record]).detail).toContain('value="https://relay.example.test/v1"');
  const own = { ...record, baseUrl: 'https://api.anthropic.com' };
  expect(renderProvider(own.models, [own]).detail).not.toContain('data-testid="provider-endpoint"');
});
