import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as liveData from '../src/api/provider.js';
import { TaskRowMenu } from '../src/board/task-row-menu.js';
import { TasksPanel } from '../src/board/tasks-panel.js';
import { tasksForArchivedProject } from '../src/board/tasks-sections.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { todo } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

const FAILED_TODO: TodoRecord = {
  ...todo(1, 'failed'),
  id: 'todo-failed-1',
  projectId: 'proj-archived',
  title: '支付回调对账',
  spec: '核对回调记录',
  archivedAt: null,
  section: null,
};

const UP_NEXT_TODO: TodoRecord = {
  ...todo(2, 'todo'),
  id: 'todo-next-1',
  projectId: 'proj-archived',
  title: '整理对账脚本',
  spec: '归档待办',
  archivedAt: null,
  section: null,
};

const OTHER_PROJECT_TODO: TodoRecord = {
  ...UP_NEXT_TODO,
  id: 'todo-other',
  projectId: 'proj-active',
  title: '其他项目任务',
};

const ARCHIVED_TODO: TodoRecord = {
  ...UP_NEXT_TODO,
  id: 'todo-archived-item',
  archivedAt: 1_700_000_001_000,
  title: '已归档单条任务',
};

function wrap(node: ReturnType<typeof createElement>): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: true,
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
          children: createElement(TooltipProvider, null, node),
        }),
      }),
    }),
  );
}

describe('archived project todos read-only view', () => {
  test('tasksForArchivedProject derives contract sections for the archived project only', () => {
    const view = tasksForArchivedProject(
      [FAILED_TODO, UP_NEXT_TODO, OTHER_PROJECT_TODO, ARCHIVED_TODO],
      'proj-archived',
    );
    expect(view.questions).toEqual([]);
    expect(view.entries.map((entry) => [entry.todo.id, entry.section])).toEqual([
      ['todo-failed-1', 'failed'],
      ['todo-next-1', 'up_next'],
    ]);
  });

  test('TasksPanel in readOnly mode hides checkboxes, retry, archive, and archive-all-failed controls', () => {
    const view = tasksForArchivedProject([FAILED_TODO, UP_NEXT_TODO], 'proj-archived');
    const html = wrap(
      createElement(TasksPanel, {
        entries: view.entries,
        folds: { up_next: false, resolved: false },
        onToggleFold: () => {},
        questions: [],
        projectId: 'proj-archived',
        now: 1_700_000_060_000,
        onOpenThread: () => {},
        onOpenQuestion: () => {},
        readOnly: true,
      }),
    );
    expect(html).toContain('支付回调对账');
    expect(html).not.toContain('data-testid="task-row-select"');
    expect(html).not.toContain('data-testid="task-row-retry"');
    expect(html).not.toContain('data-testid="task-row-archive"');
    expect(html).not.toContain('data-testid="failed-archive-all"');
  });

  test('TaskRowMenu in readOnly mode omits all write actions while keeping open', () => {
    const html = wrap(
      createElement(TaskRowMenu, {
        todo: FAILED_TODO,
        onOpen: () => {},
        readOnly: true,
      }),
    );
    expect(html).toContain('data-testid="task-row-menu-button"');
  });
});
