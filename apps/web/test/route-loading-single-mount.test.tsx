import type { ProviderRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ProvidersSection } from '../src/resources/providers-page.js';

function wrapLive(client: QueryClient, teamId: string, child: ReactNode): ReactNode {
  return createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(QueryClientProvider, {
      client,
      children: createElement(LiveDataContext.Provider, {
        value: {
          live: true,
          teamId,
          userName: 'Owner',
          user: { displayName: 'Owner', avatarUrl: null },
          instanceQuery: undefined,
        },
        children: createElement(MemoryRouter, {
          initialEntries: ['/app/settings/routing'],
          children: createElement(TooltipProvider, null, child),
        }),
      }),
    }),
  });
}

describe('route-loading single-mount and stable initial sections (#5878)', () => {
  test('App.tsx eagerly imports pure redirect routes and co-loads BoardPage with ChiefRoot', () => {
    const appSrc = readFileSync(resolve(import.meta.dirname, '../src/App.tsx'), 'utf8');
    expect(appSrc).toContain("import { ProjectHomeRedirect } from './pages/project-redirect.js'");
    expect(appSrc).toContain('LegacyModelRoutingRedirect');
    expect(appSrc).toContain('SettingsRedirect');
    expect(appSrc).not.toContain("const ProjectHomeRedirect = retryableLazy");
    expect(appSrc).not.toContain("const SettingsRedirect = retryableLazy");
    expect(appSrc).not.toContain("const LegacyModelRoutingRedirect = retryableLazy");
    expect(appSrc).toMatch(/BoardPage\.preload\(\)/);
    expect(appSrc).toMatch(/Promise\.all\(\[\s*import\('\.\/coordinator\/chief-root\.js'\),\s*BoardPage\.preload\(\)/);
  });

  test('TasksScheduleList passes a non-pulsing drawer skeleton matching TasksPanel', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../src/board/tasks-schedule-list.tsx'),
      'utf8',
    );
    expect(src).toContain('skeleton={<SchedulesSkeleton />}');
    expect(src).toContain('animate-none');
  });

  test('ProvidersSection keeps subscription lead section positioned above cached API-key providers while accounts query is pending', () => {
    const teamId = 'team-routing-stable';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const record: ProviderRecord = {
      kind: 'custom',
      providerId: 'anthropic',
      id: 'prov-stable',
      label: 'Anthropic Direct',
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      authHeader: true,
      compat: {},
      models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      configurationFingerprint: 'b'.repeat(32),
      createdBy: 'owner',
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_000_000,
    };
    client.setQueryData(['machines', teamId], [
      {
        id: 'm-1',
        name: 'Host 1',
        online: true,
        capabilities: {
          accounts: {
            claude: {
              activeAccountId: 'acc-1',
              accounts: [{ id: 'acc-1', label: 'Primary', state: 'signed-in', paused: false }],
            },
          },
        },
      },
    ]);
    client.setQueryData(['model-sources', teamId], { sources: [] });
    client.setQueryData(['providers', teamId], { providers: [record], presets: [], order: null });

    const html = renderToStaticMarkup(wrapLive(client, teamId, createElement(ProvidersSection)));
    expect(html).toContain('data-instance-id="provider:prov-stable"');
    expect(html).toContain('订阅');
    expect(html).toContain('API key');
    expect(html.indexOf('订阅')).toBeLessThan(html.indexOf('data-instance-id="provider:prov-stable"'));
  });
});
