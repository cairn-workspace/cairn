import type { UsableFavorite } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ChiefOutageBanner } from '../src/coordinator/chief-outage-banner.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { NOW } from './helpers.js';

const TEAM_ID = 'team-1';
const THREAD_ID = 'thread-1';

const FAVORITE: UsableFavorite = {
  provider: 'relay-b',
  modelId: 'glm-5',
  thinkingLevel: null,
  name: 'GLM-5',
  wireModelId: 'glm-5',
};

function render(children: ReactNode, cached: [readonly unknown[], unknown][] = []): string {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  for (const [key, data] of cached) client.setQueryData(key, data);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(I18nProvider, { initialLocale: 'zh', children }),
    }),
  );
}

test('a parked Coordinator turn offers its usable favorites in place of the settings link', () => {
  const outage = { reason: 'quota' as const, model: 'claude-opus', retryAt: NOW + 60_000 };
  const key = [
    'model-choices',
    `/api/teams/${TEAM_ID}/chief/threads/${THREAD_ID}`,
    `quota|${outage.retryAt}`,
  ];
  const thread = { teamId: TEAM_ID, threadId: THREAD_ID };
  const withFavorite = render(
    createElement(ChiefOutageBanner, { outage, thread, onSettings: () => undefined }),
    [[key, { models: [FAVORITE] }]],
  );
  expect(withFavorite).toContain('改用 GLM-5');
  expect(withFavorite).not.toContain('给 Coordinator 换模型');
  const withNone = render(
    createElement(ChiefOutageBanner, { outage, thread, onSettings: () => undefined }),
    [[key, { models: [] }]],
  );
  expect(withNone).not.toContain('data-testid="model-choice"');
  expect(withNone).toContain('给 Coordinator 换模型');
});
