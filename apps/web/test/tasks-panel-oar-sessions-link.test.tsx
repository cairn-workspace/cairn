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

function renderTasksPanel(extra: Partial<Parameters<typeof TasksPanel>[0]> = {}): string {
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
              ...extra,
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

describe('coming back from a task', () => {
  const doneTask = (id: string, title: string) => ({
    todo: {
      id,
      teamId: 'team-1',
      projectId: 'project-1',
      title,
      spec: title,
      phase: 'done' as const,
      phaseAt: 1,
      seqNum: 1,
      orderIndex: 0,
      assignment: null,
      agent: null,
      latestBuildId: null,
      lastRunAt: null,
      hasChanges: false,
      hasPlan: false,
      buildHistory: [],
      sourceTodo: null,
      v: 1,
    },
    section: 'resolved' as const,
  });

  test('marks the task you came back from as the current row and no other', () => {
    const html = renderTasksPanel({
      entries: [doneTask('todo-a', '先看的任务'), doneTask('todo-b', '刚看完的任务')],
      folds: { up_next: false, resolved: true },
      returnedTaskId: 'todo-b',
    });
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    const current = html.slice(0, html.indexOf('aria-current="true"'));
    expect(current.lastIndexOf('data-flip-id="todo-b"')).toBeGreaterThan(
      current.lastIndexOf('data-flip-id="todo-a"'),
    );
  });
});
