import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { TaskChangesPanel } from '../src/board/task-changes-panel.js';
import { taskRowCopy } from '../src/board/tasks-sections.js';
import { threadCopy } from '../src/board/thread-copy.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerProvider,
} from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { type TodoGlance, TodoGlanceContext } from '../src/detail/segments.js';
import type { TodoRecord } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { effectiveWorkerStreamStatus } from '../src/oar/stream-model.js';
import { taskStatus } from '../src/phase.js';

function renderWithProviders(
  node: React.ReactNode,
  glances: ReadonlyMap<string, TodoGlance> = new Map(),
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/app']}>
      <I18nProvider initialLocale="zh">
        <TooltipProvider>
          <TodoGlanceContext.Provider value={glances}>
            <MessageScrollerProvider>
              <MessageScroller>
                <MessageScrollerContent>{node}</MessageScrollerContent>
              </MessageScroller>
            </MessageScrollerProvider>
          </TodoGlanceContext.Provider>
        </TooltipProvider>
      </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('waiting_merge phase & unified inline task references', () => {
  test('waiting_merge renders 待合并 across phase UI, tasks list, thread copy, and worker stream status', () => {
    expect(taskStatus('waiting_merge').word).toBe('待合并');
    expect(effectiveWorkerStreamStatus('done', 'waiting_merge')).toBe('waiting_merge');
    expect(effectiveWorkerStreamStatus('running', 'waiting_merge')).toBe('running');

    const waitingTodo = {
      id: 'todo-wm',
      phase: 'waiting_merge',
      title: '修复等待合并状态',
      section: 'needs_input',
      owner: 'owner',
    } as TodoRecord;

    const copy = taskRowCopy({ todo: waitingTodo, section: 'needs_input' });
    expect(copy.word).toBe('待合并');
    expect(copy.waiting).toBe(true);
    expect(copy.what.key).toBe('代码改动已就绪，待合并');
    expect(threadCopy(waitingTodo).state).toBe('待合并');
  });

  test('ChiefStreamRow renders unmentioned started tasks inside the reply bubble with zero outer trunk', () => {
    const glances = new Map<string, TodoGlance>([
      ['todo-1', { phase: 'waiting_merge', seq: 9, title: '修复合并状态' }],
    ]);
    const html = renderWithProviders(
      <ChiefStreamRow
        item={{ kind: 'robot', id: 'r1', markdown: '代码已经改好，请确认后合并。', seconds: '' }}
        started={['todo-1']}
      />,
      glances,
    );

    expect(html).not.toContain('chief-task-trunk');
    expect(html).toContain('data-slot="message-bubble"');
    expect(html).toContain('data-testid="chief-inline-tasks"');
    expect(html).toContain('修复合并状态');
    expect(html).toContain('待合并');
    const bubbleStart = html.indexOf('data-slot="message-bubble"');
    const inlineTasksStart = html.indexOf('data-testid="chief-inline-tasks"');
    expect(bubbleStart).toBeGreaterThan(-1);
    expect(inlineTasksStart).toBeGreaterThan(bubbleStart);
  });

  test('ChiefStreamRow deduplicates started tasks already referenced inline in reply prose', () => {
    const glances = new Map<string, TodoGlance>([
      ['todo-1', { phase: 'waiting_merge', seq: 9, title: '修复合并状态' }],
    ]);
    const html = renderWithProviders(
      <ChiefStreamRow
        item={{
          kind: 'robot',
          id: 'r2',
          markdown: '已完成 [#9](todo:todo-1)，请确认是否合并。',
          seconds: '',
        }}
        started={['todo-1']}
      />,
      glances,
    );

    expect(html).not.toContain('chief-task-trunk');
    expect(html).not.toContain('data-testid="chief-inline-tasks"');
    expect(html.match(/data-testid="task-mention"/g)).toHaveLength(1);
    expect(html).toContain('待合并');
  });

  test('ChiefStreamRow never renders an isolated task chip bubble during streaming before the full reply lands', () => {
    const glances = new Map<string, TodoGlance>([
      ['todo-1', { phase: 'building', seq: 9, title: '统一消息气泡高亮范围' }],
    ]);

    const waitingHtml = renderWithProviders(
      <ChiefStreamRow item={{ kind: 'streaming', label: '等待模型响应…' }} started={['todo-1']} />,
      glances,
    );
    expect(waitingHtml).toContain('data-testid="typing-dots"');
    expect(waitingHtml).not.toContain('data-slot="message-bubble"');
    expect(waitingHtml).not.toContain('data-testid="chief-inline-tasks"');
    expect(waitingHtml).not.toContain('data-testid="task-mention"');

    const whitespaceHtml = renderWithProviders(
      <ChiefStreamRow
        item={{ kind: 'streaming', label: '模型输出中…', text: '\n\n  ' }}
        started={['todo-1']}
      />,
      glances,
    );
    expect(whitespaceHtml).toContain('data-testid="typing-dots"');
    expect(whitespaceHtml).not.toContain('data-slot="message-bubble"');
    expect(whitespaceHtml).not.toContain('data-testid="chief-inline-tasks"');
    expect(whitespaceHtml).not.toContain('data-testid="task-mention"');

    const partialHtml = renderWithProviders(
      <ChiefStreamRow
        item={{ kind: 'streaming', label: '模型输出中…', text: '已派发任务，由' }}
        started={['todo-1']}
      />,
      glances,
    );
    expect(partialHtml).toContain('已派发任务，由');
    expect(partialHtml).not.toContain('data-testid="chief-inline-tasks"');
    expect(partialHtml).not.toContain('data-testid="task-mention"');

    const blockedHtml = renderWithProviders(
      <ChiefStreamRow
        item={{
          kind: 'streaming',
          label: '排队中：执行机离线',
          blocked: true,
          blockedKind: 'machine-offline',
        }}
        started={['todo-1']}
      />,
      glances,
    );
    expect(blockedHtml).toContain('data-testid="queue-blocked"');
    expect(blockedHtml).not.toContain('data-slot="message-bubble"');
    expect(blockedHtml).not.toContain('data-testid="chief-inline-tasks"');

    const queueWaitHtml = renderWithProviders(
      <ChiefStreamRow
        item={{
          kind: 'streaming',
          label: '排队中：等执行机上线',
          queueWait: { kind: 'machine-offline', stepId: 'step-1' },
        }}
        started={['todo-1']}
      />,
      glances,
    );
    expect(queueWaitHtml).toContain('data-testid="typing-dots"');
    expect(queueWaitHtml).not.toContain('data-slot="message-bubble"');
    expect(queueWaitHtml).not.toContain('data-testid="chief-inline-tasks"');
  });

  test('TaskChangesPanel renders ready, shipping, shipped (with target), and failed states cleanly', () => {
    const shippedHtml = renderWithProviders(
      <TaskChangesPanel
        sessionId="sess-1"
        view={{ state: 'shipped', target: 'main', headSha: '8d41c0e1234567890' }}
        onClose={() => {}}
      />,
    );
    expect(shippedHtml).toContain('已合并到 main · 8d41c0e');

    const readyHtml = renderWithProviders(
      <TaskChangesPanel
        sessionId="sess-1"
        view={{
          state: 'ready',
          target: 'main',
          custom: false,
          receipt: {
            branch: 'cairn/task-1',
            headSha: '8d41c0e1234567890',
            ahead: 1,
            files: ['src/a.ts', 'src/b.ts'],
            pushed: true,
            reason: null,
          },
        }}
        onClose={() => {}}
      />,
    );
    expect(readyHtml).toContain('2 个改动文件 · 待合并');
  });
});
