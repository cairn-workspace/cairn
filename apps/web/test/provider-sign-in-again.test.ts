import type { ProviderRecord, RoutingConnection } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { resolveScenario } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ProvidersSection } from '../src/resources/providers-page.js';

vi.mock('../src/fixtures/scenario.js', { spy: true });
afterEach(() => vi.restoreAllMocks());

const NOW = Date.UTC(2026, 10, 25, 8);

function renderProviders(opts: {
  providers?: ProviderRecord[];
  connections?: RoutingConnection[];
  item?: string;
}) {
  vi.mocked(resolveScenario).mockReturnValue({
    todos: [],
    now: NOW,
    resources: {
      skills: [],
      mcpServers: [],
      machines: [],
      providers: opts.providers ?? [],
      providerSources: [],
      accounts: { routing: { connections: opts.connections ?? [] } },
    },
  });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
          initialEntries: [opts.item === undefined ? '/' : `/?item=${opts.item}`],
          children: createElement(TooltipProvider, null, createElement(ProvidersSection)),
        }),
      }),
    }),
  );
}

describe('provider re-sign-in', () => {
  it('renders primary Sign in again button on unauthenticated Codex OAuth provider card', () => {
    const codex: ProviderRecord = {
      id: 'prov-codex',
      label: 'ChatGPT',
      kind: 'custom',
      providerId: 'openai-codex',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      api: 'openai-responses',
      authHeader: false,
      compat: {},
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
      createdBy: 'owner',
      createdAt: NOW,
      updatedAt: NOW,
    };
    const html = renderProviders({
      providers: [codex],
      item: 'provider:prov-codex',
      connections: [
        {
          id: 'prov-codex',
          vendor: 'openai',
          kind: 'subscription',
          models: ['gpt-5-codex'],
          available: false,
        },
      ],
    });
    expect(html).toContain('data-testid="provider-sign-in-again"');
    expect(html).toContain('重新登录');
  });
});
