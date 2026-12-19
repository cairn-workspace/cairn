import { TODO_PHASE_CONTRACT } from '@cairn/shared';
import { act, cloneElement, createElement, type ReactElement, type ReactNode, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { OpenTaskContext, useOpenTaskClick } from '../src/board/open-task-context.js';
import { OpenedTaskDrawer, TaskStreamView } from '../src/board/task-stream-view.js';
import { TasksPanel } from '../src/board/tasks-panel.js';
import { taskRowCopy, unfinishableLead } from '../src/board/tasks-sections.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { TodoRecord } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { oarSessionIdOfTodo } from '../src/oar/session-link.js';
import type {
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
} from '../src/oar/stream-controller.js';
import { installPresenceDom } from './presence-dom.js';

/** Leaf UI is stubbed so the wiring test runs on the tiny presence DOM. */
const captured: {
  openThread?: (id: string) => void;
  back?: () => void;
  sessionId?: string;
  priorSessionIds?: readonly string[];
  view?: 'list' | 'stream';
  streamStatus?: string | null;
  chipLabel?: unknown;
  chipTone?: string;
} = {};

vi.mock('../src/components/ui/status-chip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/ui/status-chip.js')>()),
  StatusChip: ({ children, tone }: { children: ReactNode; tone: string }) => {
    captured.chipLabel = children;
    captured.chipTone = tone;
    return createElement('span', null, children);
  },
}));

vi.mock('../src/board/tasks-panel.js', () => ({
  TasksPanel: ({ onOpenThread }: { onOpenThread: (id: string) => void }) => {
    captured.openThread = onOpenThread;
    captured.view = 'list';
    return createElement('div', { 'data-testid': 'task-list' }, 'Task list');
  },
}));

vi.mock('../src/oar/worker-conversation.js', async () => {
  const { useEffect } = await import('react');
  return {
  WorkerConversation: ({
    sessionId,
    priorSessionIds,
    onStreamStatus,
    endedEmpty,
  }: {
    sessionId: string;
    priorSessionIds?: readonly string[];
    onStreamStatus?: (status: string | null) => void;
    endedEmpty?: ReactNode;
  }) => {
    captured.sessionId = sessionId;
    captured.priorSessionIds = priorSessionIds;
    captured.view = 'stream';
    useEffect(() => onStreamStatus?.(captured.streamStatus ?? null), [onStreamStatus]);
    return createElement(
      'div',
      { 'data-testid': 'worker-conversation', 'data-session-id': sessionId },
      'Worker conversation',
      endedEmpty,
    );
  },
  };
});

// The head's model picker reads the task's model over the API; this wiring test has no query client or media queries.
vi.mock('../src/api/conversation-model.js', () => ({
  useSessionModelControl: () => null,
  useTaskModelControl: () => null,
}));
vi.mock('../src/coordinator/composer-model-chip.js', () => ({
  useComposerModel: () => ({ chip: null, menuRow: null }),
}));
vi.mock('../src/board/use-narrow.js', () => ({ useNarrow: () => false }));

vi.mock('../src/components/icon-tooltip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/icon-tooltip.js')>()),
  IconTooltip: ({ trigger, children }: { trigger: ReactElement; children: unknown }) =>
    cloneElement(trigger, {}, children as never),
}));

vi.mock('../src/components/ui/button.js', () => ({
  Button: ({
    onClick,
    children,
    render,
    ...props
  }: {
    onClick?: () => void;
    children?: unknown;
    render?: { type: unknown; props: Record<string, unknown> };
    'data-testid'?: string;
  }) => {
    if (props['data-testid'] === 'task-stream-back') captured.back = onClick;
    if (render !== undefined) {
      return createElement(render.type as never, { ...render.props, ...props }, children as never);
    }
    return createElement('button', props, children as never);
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function todo(overrides: Partial<TodoRecord> = {}): TodoRecord {
  return {
    id: 'todo-1',
    teamId: 'team-1',
    projectId: 'p1',
    title: 'Docs from dispatch',
    spec: 'Write the docs',
    phase: 'building',
    phaseAt: 1,
    seqNum: 7,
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
    ...overrides,
  } as TodoRecord;
}

function fakeController(options: OarWorkerStreamControllerOptions): OarWorkerStreamController {
  return {
    getState: () => ({
      sessionId: options.sessionId,
      status: 'live',
      afterSeq: 0,
      records: [],
      items: [],
      error: null,
    }),
    subscribe: () => () => {},
    sendInput: async (text) => ({ clientMessageId: `m-${text.length}` }),
    close: () => {},
    dispose: () => {},
  };
}

function providers(children: unknown): unknown {
  return createElement(QueryClientProvider, {
    client: new QueryClient(),
    children: createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(MemoryRouter, {
        initialEntries: ['/app'],
        children: createElement(TooltipProvider, { children: children as never }),
      }),
    }),
  });
}

function panelProps(item: TodoRecord) {
  return {
    entries: [{ todo: item, section: 'working' as const }],
    questions: [],
    projectId: null,
    now: 2,
    onClose: () => {},
    onOpenQuestion: () => {},
    onAddTask: async () => 'saved' as const,
    machines: [],
    hosted: true,
  };
}

describe('task side panel stream', () => {
  test('reads the OAR session id safely from a task without widening its type', () => {
    expect(oarSessionIdOfTodo(todo({ latestBuildId: 'build-1' }))).toBeNull();
    expect(
      oarSessionIdOfTodo(
        todo({ latestBuildId: 'build-1', oarSessionId: 'session-9' } as Partial<TodoRecord>),
      ),
    ).toBe('session-9');
    expect(oarSessionIdOfTodo(todo())).toBeNull();
    expect(oarSessionIdOfTodo(null)).toBeNull();
    expect(oarSessionIdOfTodo({})).toBeNull();
  });

  test('a task restarted on a new session hands its earlier sessions to the conversation, oldest first', () => {
    renderToStaticMarkup(
      providers(
        createElement(TaskStreamView, {
          todo: todo({
            latestBuildId: 'session-now',
            oarSessionId: 'session-now',
            buildHistory: [
              { buildId: 'session-first', createdAt: 1 },
              { buildId: 'session-before-restart', createdAt: 2 },
              { buildId: 'session-now', createdAt: 3 },
            ],
          } as Partial<TodoRecord>),
          onBack: () => {},
          onClose: () => {},
          toolbarSlot: null,
          createController: fakeController,
        }),
      ) as never,
    );
    expect(captured.sessionId).toBe('session-now');
    expect(captured.priorSessionIds).toEqual(['session-first', 'session-before-restart']);
  });

  test('renders the drawer head once with back, title and close', () => {
    const html = renderToStaticMarkup(
      providers(
        createElement(TaskStreamView, {
          todo: todo({ latestBuildId: 'session-1', oarSessionId: 'session-1' }),
          onBack: () => {},
          onClose: () => {},
          toolbarSlot: null,
          createController: fakeController,
        }),
      ) as never,
    );
    expect(html).toContain('data-testid="task-stream-panel"');
    expect(html).toContain('data-session-id="session-1"');
    expect(html).toContain('data-testid="worker-conversation"');
    expect(html.match(/data-testid="side-panel-head"/g)).toHaveLength(1);
    const head = html.slice(
      html.indexOf('data-testid="side-panel-head"'),
      html.indexOf('data-testid="task-stream-panel"'),
    );
    expect(head).not.toContain('border-b');
    for (const part of ['task-stream-back', 'task-stream-title', 'side-panel-close']) {
      expect(head).toContain(`data-testid="${part}"`);
    }
    expect(html).not.toContain('data-testid="run-trace-link"');
    expect(html).not.toContain('href="/app/runs/session-1"');
    expect(html).not.toContain('href="/oar/sessions/session-1"');
    expect(html).not.toContain('data-testid="task-stream-session-link"');
    expect(html.match(/data-testid="task-stream-back"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="返回"');
    expect(html).toContain('Docs from dispatch');
  });

  test('docked task view renders title inside the single head row and closes with task-stream-back', () => {
    const html = renderToStaticMarkup(
      providers(
        createElement(TaskStreamView, {
          todo: todo({ latestBuildId: 'session-1', oarSessionId: 'session-1' }),
          docked: true,
          onBack: () => {},
          onClose: () => {},
          toolbarSlot: null,
          createController: fakeController,
        }),
      ) as never,
    );
    const head = html.slice(
      html.indexOf('data-testid="side-panel-head"'),
      html.indexOf('data-testid="task-stream-panel"'),
    );
    expect(head).toContain('h-8.5');
    expect(head).not.toContain('border-b');
    expect(head).toContain('data-testid="task-stream-title"');
    expect(head).toContain('data-testid="task-stream-back"');
    expect(head).toContain('aria-label="收起"');
    expect(head).not.toContain('data-testid="side-panel-close"');
  });

  test('a parked task without a session shows a quiet title and status instead of a panel', () => {
    const html = renderToStaticMarkup(
      providers(
        createElement(TaskStreamView, {
          todo: todo({ phase: 'todo', latestBuildId: null }),
          onBack: () => {},
          onClose: () => {},
          toolbarSlot: null,
        }),
      ) as never,
    );
    expect(html).toContain('data-testid="task-stream-waiting"');
    expect(html).toContain('Docs from dispatch');
    expect(html).toContain('待开始');
    expect(html).not.toContain('data-testid="task-stream-trace-link"');
    expect(html).not.toContain('data-testid="worker-conversation"');
  });

  test('a finished task whose latest run is a build, not an OAR session, shows its outcome instead of a stream', () => {
    const html = renderToStaticMarkup(
      providers(
        createElement(TaskStreamView, {
          todo: todo({ phase: 'failed', latestBuildId: 'bld-1', failureCode: 'auth' }),
          onBack: () => {},
          onClose: () => {},
          toolbarSlot: null,
        }),
      ) as never,
    );
    expect(html).not.toContain('data-testid="worker-conversation"');
    expect(html).toContain('data-testid="task-stream-ended"');
    expect(html).toContain('认证或登录已失效，请检查凭据后重试');
    expect(html).toContain('没有可看的步骤。');
  });

  test('a finished task whose session left no records hands its conversation the same outcome', () => {
    const ended = (over: Partial<TodoRecord>) => {
      const html = renderToStaticMarkup(
        providers(
          createElement(TaskStreamView, {
            todo: todo({ phase: 'failed', failureCode: 'auth', ...over }),
            onBack: () => {},
            onClose: () => {},
            toolbarSlot: null,
          }),
        ) as never,
      );
      const at = html.indexOf('data-testid="task-stream-ended"');
      return at === -1 ? null : html.slice(at, html.indexOf('</div></div>', at));
    };
    const withSession = ended({ latestBuildId: 's-fail', oarSessionId: 's-fail' });
    const withoutSession = ended({ latestBuildId: 'bld-1' });
    expect(withSession).not.toBeNull();
    expect(withSession).toContain('data-testid="task-stream-ended"');
    expect(withSession).toBe(withoutSession);
  });

  test('a stopped task reads 已停止 in the drawer head, as it does in the list', async () => {
    const { host } = installPresenceDom();
    captured.streamStatus = 'cancelled';
    const root = createRoot(host as HTMLElement);
    roots.push(root);
    await act(async () => {
      root.render(
        providers(
          createElement(TaskStreamView, {
            todo: todo({ phase: 'stopped', latestBuildId: 's-stop', oarSessionId: 's-stop' }),
            onBack: () => {},
            onClose: () => {},
            toolbarSlot: null,
          }),
        ) as never,
      );
    });
    captured.streamStatus = null;
    expect(captured.chipLabel).toBe('已停止');
  });

  const OFFLINE: ReadonlyArray<readonly [TodoRecord['phase'], string | null, string]> = [
    ['building', 'running', '等待执行机上线'],
    ['queued', null, '等待执行机上线'],
    ['building', 'limited', '额度用完'],
  ];
  test.each(OFFLINE)(
    'a %s task waiting for its runner while its stream reads %s shows %s in the head',
    async (phase, stream, label) => {
      const item = todo({
        phase,
        latestBuildId: 's-offline',
        oarSessionId: 's-offline',
        waitingOn: { on: 'machine', retryAt: null, waitingFor: { machineId: 'm-mac', name: 'studio-mac' } },
      });
      const { host } = installPresenceDom();
      captured.streamStatus = stream;
      captured.chipLabel = undefined;
      const root = createRoot(host as HTMLElement);
      roots.push(root);
      await act(async () => {
        root.render(
          providers(
            createElement(TaskStreamView, {
              todo: item,
              onBack: () => {},
              onClose: () => {},
              toolbarSlot: null,
            }),
          ) as never,
        );
      });
      captured.streamStatus = null;
      expect(captured.chipLabel).toBe(label);
    },
  );

  test('a running task whose runner went offline reads 等待执行机上线 in the head while its row waits for that runner', async () => {
    const item = todo({
      phase: 'building',
      latestBuildId: 's-offline',
      oarSessionId: 's-offline',
      waitingOn: { on: 'machine', retryAt: null, waitingFor: { machineId: 'm-mac', name: 'studio-mac' } },
    });
    const { host } = installPresenceDom();
    captured.streamStatus = 'running';
    captured.chipLabel = undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);
    await act(async () => {
      root.render(
        providers(
          createElement(TaskStreamView, {
            todo: item,
            onBack: () => {},
            onClose: () => {},
            toolbarSlot: null,
          }),
        ) as never,
      );
    });
    captured.streamStatus = null;
    expect(taskRowCopy({ todo: item, section: 'working' }).what).toEqual({
      key: '等 {machine} 上线',
      params: { machine: 'studio-mac' },
    });
    expect(captured.chipLabel).toBe('等待执行机上线');
    expect(captured.chipTone).toBe('idle');
  });

  const ENDED: ReadonlyArray<readonly [TodoRecord['phase'], string | null]> = (
    ['done', 'failed', 'stopped', 'closed'] as const
  ).flatMap((phase) =>
    (['done', 'failed', 'cancelled', null] as const).map((stream) => [phase, stream] as const),
  );
  test.each(ENDED)(
    'a %s task whose session reports %s shows one end state in its list row and drawer head',
    async (phase, stream) => {
      const item = todo({ phase, latestBuildId: 's-end', oarSessionId: 's-end' });
      const { host } = installPresenceDom();
      captured.streamStatus = stream;
      captured.chipLabel = undefined;
      captured.chipTone = undefined;
      const root = createRoot(host as HTMLElement);
      roots.push(root);
      await act(async () => {
        root.render(
          providers(
            createElement(TaskStreamView, {
              todo: item,
              onBack: () => {},
              onClose: () => {},
              toolbarSlot: null,
            }),
          ) as never,
        );
      });
      captured.streamStatus = null;
      const section = TODO_PHASE_CONTRACT[phase].section;
      const row = taskRowCopy({ todo: item, section });
      const lead = unfinishableLead(item);
      expect(captured.chipLabel).toBe(row.word);
      expect(captured.chipTone === 'failed').toBe(lead.glyph === 'failed');
      expect(lead.glyph === 'failed').toBe(phase === 'failed');
    },
  );

  test('a chat task mention hands the task to the side panel handler', () => {
    const openTask = vi.fn();
    let handler: ReturnType<typeof useOpenTaskClick> | undefined;
    function Probe() {
      handler = useOpenTaskClick('todo-1');
      return null;
    }
    renderToStaticMarkup(
      createElement(OpenTaskContext.Provider, { value: openTask }, createElement(Probe)),
    );
    const preventDefault = vi.fn();
    handler?.({
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault,
    } as unknown as Parameters<NonNullable<typeof handler>>[0]);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(openTask).toHaveBeenCalledWith('todo-1');
  });

  test('clicking a task opens the worker stream with its session id and back returns to the list', async () => {
    const { host } = installPresenceDom();

    const item = todo({ latestBuildId: 'session-1', oarSessionId: 'session-1' });
    function Host() {
      const [openedTaskId, setOpenedTaskId] = useState<string | null>(null);
      return createElement(OpenedTaskDrawer, {
        todos: [item],
        openedTaskId,
        onOpenTask: setOpenedTaskId,
        onClose: () => {},
        toolbarSlot: null,
        children: createElement(TasksPanel, {
          ...panelProps(item),
          onOpenThread: setOpenedTaskId,
        } as never),
      });
    }

    const root = createRoot(host as HTMLElement);
    roots.push(root);
    await act(async () => {
      root.render(providers(createElement(Host)) as never);
    });
    expect(captured.openThread).toBeTypeOf('function');

    await act(async () => {
      captured.openThread?.(item.id);
    });
    expect(captured.sessionId).toBe('session-1');
    expect(captured.view).toBe('stream');

    await act(async () => {
      captured.back?.();
    });
    expect(captured.view).toBe('list');
  });

  test('opens an archived task directly into its worker stream when it is not in active todos', async () => {
    const { host } = installPresenceDom();
    const archivedItem = todo({
      id: 'todo-archived',
      title: '已归档的排查任务',
      phase: 'done',
      latestBuildId: 'session-archived',
      oarSessionId: 'session-archived',
      archivedAt: 1_700_000_000_000,
    });
    const root = createRoot(host as HTMLElement);
    roots.push(root);
    await act(async () => {
      root.render(
        providers(
          createElement(OpenedTaskDrawer, {
            todos: [],
            archivedTodos: [archivedItem],
            openedTaskId: archivedItem.id,
            onOpenTask: () => {},
            onClose: () => {},
            toolbarSlot: null,
            children: createElement('div', { 'data-testid': 'fallback-list' }),
          }),
        ) as never,
      );
    });
    expect(captured.sessionId).toBe('session-archived');
    expect(captured.view).toBe('stream');
  });
});
