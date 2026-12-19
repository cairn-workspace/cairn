import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { TaskChangesPanel } from '../src/board/task-changes-panel.js';
import { taskShipView } from '../src/board/task-ship.js';
import { headStatusOf } from '../src/board/task-stream-view.js';
import { taskRowCopy } from '../src/board/tasks-sections.js';
import { todoGlanceOf } from '../src/coordinator/chief-task-refs.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { TaskWord, TodoGlanceContext } from '../src/detail/segments.js';
import type { TodoRecord } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

const project = { repoKind: 'github', baseBranch: 'main', shipInstruction: null } as const;
const receipt = {
  branch: 'cairn/task-q',
  headSha: '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9',
  ahead: 1,
  files: ['src/board/count-badge.tsx'],
  pushed: true,
  reason: null,
};
const latest = { at: 1, receipt } as never;

const queuedTodo = (ahead?: number) =>
  ({
    id: 'todo-q',
    title: '看板列标题加数量',
    owner: 'owner',
    phase: 'waiting_merge',
    ship: { state: 'queued', target: 'main', at: 2, ...(ahead !== undefined ? { ahead } : {}) },
  }) as TodoRecord;

function render(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/app']}>
      <I18nProvider initialLocale="zh">
        <TooltipProvider>{node}</TooltipProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe('a task waiting for an earlier merge of the same project', () => {
  test('its header chip reads 排队合并', () => {
    expect(headStatusOf(queuedTodo(1), 'waiting_merge', false)).toEqual({
      tone: 'idle',
      label: '排队合并',
    });
  });

  test('the task ahead of it reads 正在合并 in its row', () => {
    const merging = { ...queuedTodo(), ship: { state: 'shipping', target: 'main', at: 2 } } as TodoRecord;
    expect(taskRowCopy({ todo: merging, section: 'working' }).what).toEqual({ key: '正在合并' });
  });

  test('its row says only that it is queued and how many are ahead', () => {
    expect(taskRowCopy({ todo: queuedTodo(2), section: 'working' }).what).toEqual({
      key: '排队合并，前面还有 {count} 个',
      params: { count: 2 },
    });
    expect(taskRowCopy({ todo: queuedTodo(), section: 'working' }).what).toEqual({
      key: '排队合并',
    });
  });

  test('a Coordinator chat chip reads 排队合并 for it and 合并中 for the task ahead, not 待合并', () => {
    const merging = {
      ...queuedTodo(),
      id: 'todo-m',
      ship: { state: 'shipping', target: 'main', at: 1 },
    } as TodoRecord;
    const glances = new Map([
      ['todo-q', todoGlanceOf(queuedTodo(1))],
      ['todo-m', todoGlanceOf(merging)],
    ]);
    const chip = (todoId: string) =>
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={['/app']}>
            <I18nProvider initialLocale="zh">
              <TooltipProvider>
                <TodoGlanceContext.Provider value={glances}>
                  <TaskWord todoId={todoId} label="看板列标题加数量" href="/app" />
                </TodoGlanceContext.Provider>
              </TooltipProvider>
            </I18nProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    expect(chip('todo-q')).toContain('排队合并');
    expect(chip('todo-q')).not.toContain('待合并');
    expect(chip('todo-m')).toContain('合并中');
    expect(chip('todo-m')).not.toContain('待合并');
  });

  test('its changes panel shows the queue line and offers no merge button', () => {
    const todo = queuedTodo(1);
    const view = taskShipView({ ship: todo.ship, project, latest });
    expect(view).toMatchObject({ state: 'queued', ahead: 1 });
    if (view === null) throw new Error('queued view missing');
    const html = render(<TaskChangesPanel sessionId="s-q" view={view} onClose={() => {}} />);
    expect(html).toContain('排队合并，前面还有 1 个');
    expect(html).not.toContain('data-testid="task-ship-button"');
  });
});
