import type { StreamRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { type TodoGlance, TodoGlanceContext } from '../src/detail/segments.js';
import {
  type ChiefDisclosure,
  discloseSteps,
  type GroupedRow,
  groupThreadEvents,
} from '../src/coordinator/thread-activity.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import type { ChiefStreamItem } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import type {
  OarWorkerControlCapabilities,
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
  OarWorkerStreamState,
} from '../src/oar/stream-controller.js';
import { controlRejectionOfRecords } from '../src/oar/stream-controller.js';
import {
  displayItemOfStreamRecord,
  type OarStreamBadgeStatus,
  type OarStreamDisplayItem,
} from '../src/oar/stream-model.js';
import { useOarWorkerStreamController } from '../src/oar/use-worker-stream.js';
import {
  useWorkerSends,
  WorkerConversationView,
  workerChiefStream,
} from '../src/oar/worker-conversation.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
});

function streamState(overrides: Partial<OarWorkerStreamState> = {}): OarWorkerStreamState {
  return {
    sessionId: 'session-1',
    status: 'live',
    afterSeq: 0,
    records: [],
    items: [],
    error: null,
    ...overrides,
  };
}

function itemOf(kind: StreamRecord['kind'], payload: unknown, globalSeq: number): OarStreamDisplayItem {
  return displayItemOfStreamRecord({
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq,
    at: 1_796_992_000_000 + globalSeq,
    globalSeq,
    kind,
    payload,
  });
}

function assistantItem(text: string, globalSeq = 1): OarStreamDisplayItem {
  return itemOf('assistant', { text, messageId: `message-${globalSeq}` }, globalSeq);
}

function tagWith(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return '';
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

function renderView(
  state: OarWorkerStreamState,
  rateLimited = false,
  badge?: OarStreamBadgeStatus,
  endedEmpty?: ReactNode,
): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: new QueryClient(),
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, {
            children: createElement(WorkerConversationView, {
              sessionId: 'session-1',
              draftScope: 'todo:task-1',
              stream: { state, sendInput: async () => {}, loadOlder: async () => {} },
              badge,
              rateLimited,
              endedEmpty,
            }),
          }),
        }),
      }),
    }),
  );
}

interface FakeController {
  controller: OarWorkerStreamController;
  emit: (next: OarWorkerStreamState) => void;
  dispose: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  sendInput: ReturnType<typeof vi.fn>;
  loadOlder: ReturnType<typeof vi.fn>;
}

function fakeController(initial: OarWorkerStreamState): FakeController {
  let current = initial;
  const listeners = new Set<(state: OarWorkerStreamState) => void>();
  const sendInput = vi.fn(async () => ({ clientMessageId: 'server-echo' }));
  const loadOlder = vi.fn(async () => {});
  const close = vi.fn();
  const dispose = vi.fn(() => {
    listeners.clear();
  });
  return {
    controller: {
      getState: () => current,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      sendInput,
      loadOlder,
      close,
      dispose,
    },
    emit: (next) => {
      current = next;
      for (const listener of [...listeners]) listener(next);
    },
    dispose,
    close,
    sendInput,
    loadOlder,
  };
}

type ControllerHandle = ReturnType<typeof useOarWorkerStreamController>;

function ControllerProbe({
  sessionId,
  capabilities,
  factory,
  createClientMessageId,
  onHandle,
}: {
  sessionId: string;
  capabilities?: OarWorkerControlCapabilities;
  factory: (options: OarWorkerStreamControllerOptions) => OarWorkerStreamController;
  createClientMessageId?: () => string;
  onHandle: (handle: ControllerHandle) => void;
}) {
  const handle = useOarWorkerStreamController({ sessionId, capabilities, createController: factory, createClientMessageId });
  onHandle(handle);
  return null;
}

describe('a task conversation is the Coordinator conversation at the steps disclosure', () => {
  const worked = () =>
    streamState({
      items: [
        itemOf('user', { event: 'user_message', input: '新建 hello.txt' }, 1),
        itemOf('thinking', { delta: { text: '先看目录' } }, 2),
        itemOf('tool', { name: 'write', input: { path: 'hello.txt' } }, 3),
        itemOf('tool', { name: 'bash', input: { command: 'cat hello.txt' } }, 4),
        assistantItem('已创建 hello.txt', 5),
      ],
    });

  const rowsAt = (disclosure: ChiefDisclosure) =>
    discloseSteps(
      groupThreadEvents(workerChiefStream(worked().items, 'done').map((item, i) => ({ item, i }))),
      disclosure,
    );
  const rowHtml = (item: GroupedRow['item']) =>
    renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(MessageScrollerProvider, {
                children: createElement(MessageScroller, {
                  children: createElement(ChiefStreamRow, { item }),
                }),
              }),
            }),
          }),
        }),
      }),
    );

  test('it is the Coordinator conversation and composer, the composer docked under the transcript', () => {
    const html = renderView(worked(), false, 'running');
    expect(html).toContain('data-testid="chief-stream"');
    expect(html.match(/data-testid="chief-composer-input"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="chief-composer-stop"');
    expect(renderView(worked(), false, 'done')).toContain('data-testid="chief-composer-send"');
    expect(html.indexOf('data-testid="chief-body"')).toBeLessThan(
      html.indexOf('data-testid="chief-composer-block"'),
    );
    expect(html).not.toContain('oar-worker-composer');
    expect(html).not.toContain('data-testid="oar-stream-view"');
  });

  test('the owner message and the reply are the Coordinator bubbles', () => {
    const [sent, , reply] = rowsAt('steps');
    if (sent === undefined || reply === undefined) throw new Error('expected rows');
    expect(sent.item).toMatchObject({
      kind: 'user',
      text: '新建 hello.txt',
      markdown: '新建 hello.txt',
    });
    const sentHtml = rowHtml(sent.item);
    expect(sentHtml).toContain('data-testid="chief-bubble"');
    expect(sentHtml).toContain('新建 hello.txt');
    const replyHtml = rowHtml(reply.item);
    expect(replyHtml).toContain('data-testid="chief-reply"');
    expect(replyHtml).toContain('已创建 hello.txt');
  });

  test('legacy steered worker user record hides [Owner attachments from this message], surfaces attachment tiles, and renders bare todo:<id> as a task chip', () => {
    const linkedId = 'WsGWbL4zXMM99uxLmfCvj';
    const steeredItem = itemOf(
      'user',
      {
        event: 'user_message',
        input:
          `主修复已由 todo:${linkedId} 同步排查。\n\n` +
          '[Owner attachments from this message]\n' +
          '![pasted-image-1.png](attachment:t1/img1.png)\n' +
          '![pasted-image-2.png](attachment:t1/img2.png)',
      },
      1,
    );
    const todoGlances = new Map<string, TodoGlance>([
      [linkedId, { phase: 'building', seq: 12, title: '排查派发过程图标不一致' }],
    ]);
    const rows = workerChiefStream([steeredItem], null);
    const [row] = discloseSteps(
      groupThreadEvents(rows.map((item, i) => ({ item, i }))),
      'steps',
    );
    if (row === undefined) throw new Error('expected steered user row');
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(TodoGlanceContext.Provider, {
                value: todoGlances,
                children: createElement(MessageScrollerProvider, {
                  children: createElement(MessageScroller, {
                    children: createElement(ChiefStreamRow, { item: row.item }),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    );
    expect(html).not.toContain('[Owner attachments from this message]');
    expect(html.match(/data-testid="chief-sent-attachment"/g)).toHaveLength(2);
    expect(html).toMatch(/<a [^>]*data-slot="task-mention"[^>]*href="\/app\?thread=WsGWbL4zXMM99uxLmfCvj"/);
    expect(html).toContain('排查派发过程图标不一致');
    expect(html).toContain('运行中');
  });

  test('at the steps level the worker steps between them fold into one closed trace', () => {
    const rows = rowsAt('steps');
    expect(rows.map(({ item }) => item.kind)).toEqual(['user', 'step-group', 'robot']);
    const trace = rows[1];
    if (trace === undefined) throw new Error('expected a trace');
    const html = rowHtml(trace.item);
    expect(html.match(/data-testid="oar-stream-steps"/g)).toHaveLength(1);
    expect(tagWith(html, 'oar-stream-steps')).toContain('data-step-count="3"');
    expect(tagWith(html, 'oar-stream-steps-toggle')).toContain('aria-expanded="false"');
    expect(html).toContain('已执行 3 步');
    expect(html).not.toContain('data-testid="oar-stream-tool"');
  });

  test('at the replies level, the Coordinator one, the same rows show no steps', () => {
    expect(rowsAt('replies').map(({ item }) => item.kind)).toEqual(['user', 'robot']);
  });

  test("the composer carries the Coordinator's + menu and context meter, the meter reading the task's context", () => {
    const usage = {
      sessionId: 'session-1',
      runEpoch: 1,
      oarSeq: 6,
      at: 1_796_992_000_006,
      globalSeq: 6,
      kind: 'usage' as const,
      payload: { agentPath: [], usage: { context: { tokens: 32_000, contextWindow: 128_000 } } },
    };
    const html = renderView({ ...worked(), records: [usage] });
    expect(html).toContain('data-testid="composer-plus"');
    expect(tagWith(html, 'composer-context-meter')).toContain('data-percent="25"');
  });

});

describe('task conversation notices', () => {
  test.each([
    ['reconnecting', '正在重连'],
    ['error', '无法连接'],
  ] as const)('shows a connection notice only when %s needs attention', (status, label) => {
    const html = renderView(streamState({ status }));
    expect(html).toContain(`data-testid="oar-worker-status-label">${label}<`);
  });

  test('a healthy live or loading stream has no banner competing with the conversation', () => {
    for (const status of ['live', 'loading'] as const) {
      const html = renderView(streamState({ status }));
      expect(html).not.toContain('data-testid="oar-worker-status"');
      expect(html).not.toContain('已连接');
    }
  });

  test('renders the follow-up composer for a running task and a finished one', () => {
    const runningHtml = renderView(streamState({ items: [assistantItem('处理中')] }));
    expect(runningHtml).toContain('给这个任务补充说明…');
    expect(runningHtml).not.toContain('data-testid="oar-worker-side-question-toggle"');
    expect(runningHtml).not.toContain('data-testid="oar-worker-compact-btn"');
    const done = streamState({
      items: [assistantItem('完成了'), itemOf('lifecycle', { event: 'turn_ended', outcome: 'completed' }, 2)],
    });
    expect(renderView(done)).toContain('继续这个任务…');
  });

  test('shows a retryable notice when loading older history fails', () => {
    const html = renderView(
      streamState({
        items: [assistantItem('任务已经完成')],
        hasOlder: true,
        loadOlderError: '更早的记录未能读取',
      }),
    );
    expect(html).toContain('data-testid="oar-worker-older-error"');
    expect(html).toContain('未能加载，重试');
    expect(html).toContain('data-testid="oar-worker-older-retry"');
    expect(html).toContain('data-testid="failure-marker-detail"');
  });

  test('does not show the older-history error notice on a clean conversation', () => {
    const html = renderView(streamState({ items: [assistantItem('任务已经完成')], hasOlder: true }));
    expect(html).not.toContain('data-testid="oar-worker-older-error"');
  });

  test('shows the empty line only after loading settles, saying what will appear', () => {
    expect(renderView(streamState({ status: 'loading' }))).not.toContain('暂无记录');
    const html = renderView(streamState({ status: 'live' }));
    expect(html).toContain('暂无记录');
    expect(html).toContain('任务开始运行后，它的每一步会出现在这里。');
  });

  test.each(['failed', 'done', 'cancelled'] as const)(
    'a %s conversation with no records says it ended and points at no 详情 it does not show',
    (badge) => {
      const html = renderView(streamState({ status: 'live' }), false, badge);
      expect(html).toContain('暂无记录');
      expect(html).toContain('任务结束前未留下任何步骤。');
      expect(html).not.toContain('详情');
      expect(html).not.toContain('任务开始运行后');
    },
  );

  test('an ended conversation with no records shows the ended state its owner hands it', () => {
    const ended = createElement('div', { 'data-testid': 'owner-ended' }, '已停止');
    const html = renderView(streamState({ status: 'live' }), false, 'cancelled', ended);
    expect(html).toContain('data-testid="owner-ended"');
    expect(html).not.toContain('暂无记录');
    expect(renderView(streamState({ status: 'live' }), false, undefined, ended)).not.toContain(
      'data-testid="owner-ended"',
    );
  });

  test('keeps the failed state from claiming there are no records', () => {
    const html = renderView(streamState({ status: 'error', error: new Error('服务器不可用') }));
    expect(html).toContain('无法连接');
    expect(html).not.toContain('暂无记录');
  });

  test('shows a calm rate-limited notice with a retry hint when asked', () => {
    const html = renderView(streamState(), true);
    expect(html).toContain('data-testid="oar-worker-rate-limited"');
    expect(html).toContain('已限流，请稍后重试。');
    expect(html).not.toContain('failure-marker-detail');
  });

  test('omits the rate-limited notice on a live conversation', () => {
    expect(renderView(streamState())).not.toContain('data-testid="oar-worker-rate-limited"');
  });

  test('does not render the retired running side-question bar', () => {
    const running = renderView(streamState({ items: [assistantItem('处理中')] }));
    expect(running).not.toContain('data-testid="oar-worker-side-question-toggle"');
    expect(running).not.toContain('旁路提问');
    expect(running).not.toContain('data-testid="oar-worker-notices"');
  });

  test('rate-limited worker notices expose SwitchModelAction when model control is present', () => {
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(WorkerConversationView, {
                sessionId: 'session-1',
                draftScope: 'todo:task-1',
                stream: {
                  state: streamState(),
                  sendInput: async () => {},
                  loadOlder: async () => {},
                },
                rateLimited: true,
                model: {
                  model: {
                    choice: null,
                    next: { provider: 'claude-code', modelId: 'claude-sonnet' },
                    projectDefault: { provider: 'claude-code', modelId: 'claude-sonnet' },
                    fromNextTurn: false,
                    out: {
                      provider: 'claude-code',
                      modelId: 'claude-sonnet',
                      wholeProvider: true,
                      reason: 'quota',
                      resumesAt: null,
                    },
                  },
                  noModel: false,
                  choose: () => undefined,
                },
              }),
            }),
          }),
        }),
      }),
    );
    expect(html).toContain('data-testid="oar-worker-rate-limited"');
    expect(html).toContain('data-testid="quota-limit-switch-model"');
    expect(html).toContain('切换模型');
  });
});

describe('task conversation capability gating', () => {
  test('makes the follow-up composer read-only when steer is unsupported', () => {
    const html = renderView(streamState({ capabilities: { steer: 'unsupported' } }));
    expect(tagWith(html, 'chief-composer-input')).toContain('aria-readonly="true"');
    expect(html).toContain('当前运行方式不支持追问');
  });

  test('keeps the composer active when the capability is unprobed', () => {
    const html = renderView(streamState({ capabilities: { steer: 'unprobed' } }));
    expect(tagWith(html, 'chief-composer-input')).not.toContain('aria-readonly="true"');
    expect(html).not.toContain('当前运行方式不支持追问');
  });

  test('says resume is unavailable with an honest reason', () => {
    const html = renderView(streamState({ capabilities: { resume: 'unsupported' } }));
    expect(html).toContain('data-testid="oar-worker-capability-disabled"');
    expect(html).toContain('当前运行方式不支持恢复运行');
  });

  test('surfaces a typed control rejection with its raw code and reason', () => {
    const html = renderView(
      streamState({
        controlRejection: {
          code: 'unsupported_operation',
          reason: 'this runtime cannot steer a live turn',
          requestId: 'req-7',
          raw: 'unsupported_operation: this runtime cannot steer a live turn',
        },
      }),
    );
    expect(html).toContain('data-testid="oar-worker-control-rejected"');
    expect(html).toContain('操作被运行方式拒绝');
    expect(html).toContain('data-request-id="req-7"');
    expect(html).toContain('data-testid="failure-marker-detail"');
  });

  test('extracts the latest typed control rejection without touching other error records', () => {
    const record = (kind: string, payload: unknown): StreamRecord =>
      ({
        sessionId: 'session-1',
        runEpoch: 1,
        oarSeq: 1,
        at: 1,
        globalSeq: 1,
        kind,
        payload,
      }) as StreamRecord;
    expect(
      controlRejectionOfRecords([
        record('error', { event: 'other_error', code: 'x', reason: 'not a control' }),
        record('error', {
          event: 'control_rejected',
          code: 'unsupported_operation',
          reason: 'no abort here',
        }),
      ]),
    ).toEqual({
      code: 'unsupported_operation',
      reason: 'no abort here',
      requestId: null,
      raw: 'unsupported_operation: no abort here',
    });
    expect(controlRejectionOfRecords([record('error', { event: 'control_rejected' })])).toBeNull();
  });
});

describe('inputs Cairn injected into a worker', () => {
  const BOUNDARY =
    '[Workspace boundary violation] Your tool call (bash) accessed /srv/other, which is outside your assigned worktree /w/task.';
  const QUOTA = 'The zen quota wait is over. Resume the work you paused for rate limiting.';

  test.each([
    [
      'a boundary steer',
      [
        itemOf(
          'user',
          {
            control: 'steer',
            input: BOUNDARY,
            origin: { kind: 'automation', source: 'worktree-boundary' },
          },
          1,
        ),
        itemOf('user', { event: 'user_message', input: BOUNDARY }, 2),
      ],
      '已提醒任务只在自己的工作区内操作',
    ],
    [
      'a quota resume',
      [
        itemOf(
          'user',
          { control: 'prompt', input: QUOTA, origin: { kind: 'automation', source: 'quota-resumed' } },
          1,
        ),
        itemOf('user', { event: 'user_message', input: QUOTA }, 2),
      ],
      '额度已恢复，任务继续',
    ],
    [
      'the 合并 instruction',
      [itemOf('user', { text: 'Ship it now.', clientMessageId: 'ship-1' }, 1)],
      '开始合并',
    ],
  ] as const)('%s is one notice row, never the owner\'s bubble', (_name, items, label) => {
    const rows = workerChiefStream([...items, assistantItem('On it.', 3)], 'running');
    expect(rows.filter((row) => row.kind === 'user')).toEqual([]);
    expect(rows.filter((row) => row.kind === 'note').map((row) => row.text)).toEqual([label]);
  });

  test('the owner\'s own steer stays the owner\'s bubble', () => {
    const rows = workerChiefStream(
      [
        itemOf('user', { text: 'Use the staging bucket.', clientMessageId: 'c-1' }, 1),
        itemOf('user', { control: 'steer', input: 'Use the staging bucket.', origin: { kind: 'user' } }, 2),
        itemOf('user', { event: 'user_message', input: 'Use the staging bucket.' }, 3),
      ],
      'running',
    );
    expect(rows.map((row) => row.kind)).toEqual(['user']);
  });
});

describe('useOarWorkerStreamController', () => {
  test('creates a controller for the session and disposes it on unmount', async () => {
    const { host } = installPresenceDom();
    const fake = fakeController(streamState());
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    let handle: ControllerHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          factory,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    expect(factory).toHaveBeenCalledWith({ sessionId: 'session-1' });
    expect(handle?.state.sessionId).toBe('session-1');
    expect(handle?.state.status).toBe('live');

    await act(async () => root.unmount());
    roots.pop();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  test('forwards session/runtime capability flags to the controller factory', async () => {
    const { host } = installPresenceDom();
    const fake = fakeController(streamState());
    const capabilities: OarWorkerControlCapabilities = {
      steer: 'supported',
      resume: 'unprobed',
    };
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          capabilities,
          factory,
          onHandle: () => {},
        }),
      );
    });

    expect(factory).toHaveBeenCalledWith({ sessionId: 'session-1', capabilities });
  });

  test('disposes the previous controller when the session changes', async () => {
    const { host } = installPresenceDom();
    const first = fakeController(streamState({ sessionId: 'session-1' }));
    const second = fakeController(streamState({ sessionId: 'session-2' }));
    const factory = vi.fn((options: OarWorkerStreamControllerOptions) =>
      options.sessionId === 'session-1' ? first.controller : second.controller,
    );
    let handle: ControllerHandle | undefined;
    const onHandle = (next: ControllerHandle) => {
      handle = next;
    };
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(createElement(ControllerProbe, { sessionId: 'session-1', factory, onHandle }));
    });
    expect(factory).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(ControllerProbe, { sessionId: 'session-2', factory, onHandle }));
    });

    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(factory).toHaveBeenLastCalledWith({ sessionId: 'session-2' });
    expect(handle?.state.sessionId).toBe('session-2');
  });

  test('sends owner follow-up through the controller with a generated clientMessageId', async () => {
    const { host } = installPresenceDom();
    const fake = fakeController(streamState());
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    let handle: ControllerHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          factory,
          createClientMessageId: () => 'client-42',
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    await act(async () => {
      await handle?.sendInput('继续运行');
    });

    expect(fake.sendInput).toHaveBeenCalledWith('继续运行', {
      clientMessageId: 'client-42',
    });
  });

  test('forwards loadOlder to the controller', async () => {
    const { host } = installPresenceDom();
    const fake = fakeController(streamState({ hasOlder: true }));
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    let handle: ControllerHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          factory,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    await act(async () => {
      await handle?.loadOlder();
    });

    expect(fake.loadOlder).toHaveBeenCalledTimes(1);
  });

  test('surfaces a failed older page as retryable state and clears it after retry', async () => {
    const { host } = installPresenceDom();
    const fake = fakeController(streamState({ hasOlder: true }));
    fake.loadOlder.mockImplementation(async () => {
      fake.emit(
        streamState({
          items: [assistantItem('任务已经完成')],
          hasOlder: true,
          loadOlderError: '更早的记录未能读取',
        }),
      );
    });
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    let handle: ControllerHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          factory,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    await act(async () => {
      await handle?.loadOlder();
    });

    expect(handle?.state.loadOlderError).toBe('更早的记录未能读取');

    fake.loadOlder.mockImplementation(async () => {
      fake.emit(streamState({ hasOlder: false, loadOlderError: null, olderLoaded: true }));
    });

    await act(async () => {
      await handle?.loadOlder();
    });

    expect(fake.loadOlder).toHaveBeenCalledTimes(2);
    expect(handle?.state.loadOlderError).toBeNull();
    expect(handle?.state.olderLoaded).toBe(true);
  });

  test('a page returned by loadOlder puts its record first in the conversation', async () => {
    const { host } = installPresenceDom();
    const latest = Array.from({ length: 205 }, (_, index) =>
      assistantItem(`记录 ${index + 100}`, index + 100),
    );
    const older = assistantItem('更早的记录', 1);
    const fake = fakeController(streamState({ items: latest, hasOlder: true }));
    fake.loadOlder.mockImplementation(async () => {
      fake.emit(streamState({ items: [older, ...latest], hasOlder: false, olderLoaded: true }));
    });
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    let handle: ControllerHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          factory,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    await act(async () => {
      await handle?.loadOlder();
    });

    if (handle === undefined) throw new Error('expected a controller handle');
    const rows = workerChiefStream(handle.state.items, null);
    expect(rows[0]).toMatchObject({ kind: 'robot', markdown: '更早的记录' });
    expect(rows).toHaveLength(206);
  });

  test('reflects live controller state updates', async () => {
    const { host } = installPresenceDom();
    const fake = fakeController(streamState({ status: 'loading' }));
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    let handle: ControllerHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ControllerProbe, {
          sessionId: 'session-1',
          factory,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    await act(async () => {
      fake.emit(streamState({ status: 'reconnecting' }));
    });

    expect(handle?.state.status).toBe('reconnecting');
  });
});

type Sends = ReturnType<typeof useWorkerSends>;
type SendInputFn = (text: string, options?: { clientMessageId?: string }) => Promise<void>;

function SendsProbe({
  sendInput,
  recorded,
  onSends,
}: {
  sendInput: SendInputFn;
  recorded: readonly ChiefStreamItem[];
  onSends: (sends: Sends) => void;
}) {
  onSends(useWorkerSends(sendInput, recorded));
  return null;
}

describe('a follow-up to a worker', () => {
  async function mount(sendInput: SendInputFn) {
    const { host } = installPresenceDom();
    const root = createRoot(host as HTMLElement);
    roots.push(root);
    let sends: Sends | undefined;
    const render = async (recorded: readonly ChiefStreamItem[]) => {
      await act(async () => {
        root.render(
          createElement(SendsProbe, {
            sendInput,
            recorded,
            onSends: (next) => {
              sends = next;
            },
          }),
        );
      });
    };
    await render([]);
    return { render, current: () => sends };
  }

  test('shows at once, then as sent, and gives way to the worker record of it', async () => {
    let resolve: () => void = () => {};
    const sendInput = vi.fn(() => new Promise<void>((done) => (resolve = done)));
    const probe = await mount(sendInput);
    await act(async () => probe.current()?.send('继续运行'));
    expect(sendInput).toHaveBeenCalledWith('继续运行', {
      clientMessageId: expect.any(String),
    });
    expect(probe.current()?.rows).toMatchObject([
      { kind: 'user', text: '继续运行', markdown: '继续运行', delivery: 'sending' },
    ]);
    await act(async () => resolve());
    expect(probe.current()?.rows).toHaveLength(1);
    expect(probe.current()?.rows[0]).not.toHaveProperty('delivery');
    await probe.render([{ kind: 'user', id: 'session-1:9', text: '继续运行' }]);
    expect(probe.current()?.rows).toEqual([]);
  });

  test('a failed send stays with retry, and 撤回 hands the text back', async () => {
    const sendInput = vi.fn(async () => {
      throw new Error('Runner is offline.');
    });
    const probe = await mount(sendInput);
    await act(async () => probe.current()?.send('重试一次'));
    const row = probe.current()?.rows[0];
    expect(row).toMatchObject({ kind: 'user', delivery: 'failed' });
    const key = row?.kind === 'user' ? (row.outboxKey ?? '') : '';
    await act(async () => probe.current()?.unsent.retry(key));
    expect(sendInput).toHaveBeenCalledTimes(2);
    let restored: string | null = null;
    await act(async () => {
      restored = probe.current()?.unsent.discard(key) ?? null;
    });
    expect(restored).toBe('重试一次');
    expect(probe.current()?.rows).toEqual([]);
  });

  test('does not render a duplicate bubble when the server records the echo before HTTP rejection (with or without outboxKey)', async () => {
    let rejectBeforeAck: (reason?: unknown) => void = () => {};
    const sendA = vi.fn(
      (_text: string, _options?: { clientMessageId?: string }) =>
        new Promise<void>((_, reject) => {
          rejectBeforeAck = reject;
        }),
    );
    const probeA = await mount(sendA);
    await act(async () => probeA.current()?.send('第一条无key回显'));
    await probeA.render([{ kind: 'user', id: 'srv-echo-no-key', text: '第一条无key回显' }]);
    expect(probeA.current()?.rows).toEqual([]);
    expect(probeA.current()?.stream).toHaveLength(1);

    await act(async () => {
      rejectBeforeAck(new Error('HTTP timeout after server recorded'));
    });
    await probeA.render([{ kind: 'user', id: 'srv-echo-no-key', text: '第一条无key回显' }]);
    expect(probeA.current()?.rows).toEqual([]);
    expect(probeA.current()?.stream).toHaveLength(1);

    let sentClientId: string | undefined;
    const sendB = vi.fn(async (_text: string, options?: { clientMessageId?: string }) => {
      sentClientId = options?.clientMessageId;
      throw new Error('HTTP dropped after server write');
    });
    const probeB = await mount(sendB);
    await act(async () => probeB.current()?.send('断线带key回显'));
    expect(typeof sentClientId).toBe('string');
    expect(probeB.current()?.rows).toHaveLength(1);
    expect(probeB.current()?.rows[0]).toMatchObject({ delivery: 'failed', outboxKey: sentClientId });

    await probeB.render([
      { kind: 'user', id: 'srv-echo-with-key', text: '断线带key回显', outboxKey: sentClientId },
    ]);
    expect(probeB.current()?.rows).toEqual([]);
    expect(probeB.current()?.stream).toHaveLength(1);
    expect(probeB.current()?.stream[0]).toMatchObject({
      id: 'srv-echo-with-key',
      outboxKey: sentClientId,
    });
  });

  test('retry reuses the exact clientMessageId and ignores stale rejection from a superseded attempt', async () => {
    let rejectAttempt1: (reason?: unknown) => void = () => {};
    let rejectAttempt2: (reason?: unknown) => void = () => {};
    let resolveAttempt3: () => void = () => {};
    let call = 0;
    const sendInput = vi.fn((_text: string, _options?: { clientMessageId?: string }) => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((_, reject) => {
          rejectAttempt1 = reject;
        });
      }
      if (call === 2) {
        return new Promise<void>((_, reject) => {
          rejectAttempt2 = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveAttempt3 = resolve;
      });
    });

    const probe = await mount(sendInput);
    await act(async () => probe.current()?.send('同key重试'));
    const firstRow = probe.current()?.rows[0];
    const firstKey = firstRow?.kind === 'user' ? firstRow.outboxKey : undefined;
    expect(typeof firstKey).toBe('string');

    await act(async () => {
      rejectAttempt1(new Error('first fail'));
    });
    expect(probe.current()?.rows[0]).toMatchObject({ delivery: 'failed', outboxKey: firstKey });

    await act(async () => {
      if (firstKey !== undefined) probe.current()?.unsent.retry(firstKey);
    });
    expect(sendInput).toHaveBeenNthCalledWith(2, '同key重试', { clientMessageId: firstKey });

    await act(async () => {
      if (firstKey !== undefined) probe.current()?.unsent.retry(firstKey);
    });
    expect(sendInput).toHaveBeenNthCalledWith(3, '同key重试', { clientMessageId: firstKey });

    await act(async () => {
      rejectAttempt2(new Error('stale rejection from attempt 2'));
    });
    expect(probe.current()?.rows[0]).toMatchObject({ delivery: 'sending', outboxKey: firstKey });

    await act(async () => resolveAttempt3());
    expect(probe.current()?.rows[0]).not.toHaveProperty('delivery');
  });
});
