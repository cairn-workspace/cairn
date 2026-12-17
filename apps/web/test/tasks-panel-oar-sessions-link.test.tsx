import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as liveData from '../src/api/provider.js';
import { TasksPanel } from '../src/board/tasks-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

afterEach(() => vi.restoreAllMocks());

function renderTasksPanel(): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: false,
    teamId: 'team-1',
    userName: '我',
    user: { displayName: '我', avatarUrl: null },
    instanceQuery: undefined,
  });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client,
        children: createElement(MemoryRouter, {
          children: createElement(TooltipProvider, null,
            createElement(TasksPanel, {
              entries: [],
              folds: { up_next: false, resolved: false },
              onToggleFold: () => {},
              questions: [],
              projectId: 'project-1',
              now: 0,
              onOpenThread: () => {},
              onOpenQuestion: () => {},
            }),
          ),
        }),
      }),
    }),
  );
}

describe('Tasks panel navigation', () => {
  test('does not render a redundant OAR sessions Trace link inside the tasks panel', () => {
    const html = renderTasksPanel();
    expect(html).not.toContain('data-testid="tasks-oar-sessions-link"');
    expect(html).not.toContain('href="/oar/sessions"');
  });
});
