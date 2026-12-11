import type { StreamRecord } from '@cairn/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  type OarWorkerComposer,
  OarWorkerStreamPanelView,
  type OarWorkerSendState,
  useOarWorkerComposer,
  useOarWorkerStreamController,
} from '../src/oar/worker-stream-panel.js';
import { displayItemOfStreamRecord, type OarStreamDisplayItem } from '../src/oar/stream-model.js';
import { controlRejectionOfRecords } from '../src/oar/stream-controller.js';
import type {
  OarWorkerControlCapabilities,
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
  OarWorkerStreamState,
} from '../src/oar/stream-controller.js';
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

function assistantItem(text: string, globalSeq = 1): OarStreamDisplayItem {
  const record: StreamRecord = {
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq,
    at: globalSeq,
    globalSeq,
    kind: 'assistant',
    payload: { text, messageId: `message-${globalSeq}` },
  };
  return displayItemOfStreamRecord(record);
}

function tagWith(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return '';
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

function renderView(
  state: OarWorkerStreamState,
  draft = '',
  sendState: OarWorkerSendState = 'idle',
  onLoadOlder?: () => void,
  rateLimited = false,
): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(TooltipProvider, {
        children: createElement(OarWorkerStreamPanelView, {
          state,
          draft,
          sendState,
          onDraftChange: () => {},
          onSend: () => {},
          onLoadOlder,
          rateLimited,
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

function ComposerProbe({
  sendInput,
  onComposer,
}: {
  sendInput: (text: string) => Promise<void>;
  onComposer: (composer: OarWorkerComposer) => void;
}) {
  const composer = useOarWorkerComposer(sendInput);
  onComposer(composer);
  return null;
}

describe('OarWorkerStreamPanelView', () => {
  test.each([
    ['reconnecting', '正在重连'],
    ['error', '无法连接'],
  ] as const)('shows a connection notice only when %s needs attention', (status, label) => {
    const html = renderView(streamState({ status }));
    expect(html).toContain(`data-status="${status}"`);
    expect(html).toContain(`data-testid="oar-worker-status-label">${label}<`);
  });

  test('a healthy live or loading stream has no banner competing with the conversation', () => {
    for (const status of ['live', 'loading'] as const) {
      const html = renderView(streamState({ status }));
      expect(html).not.toContain('data-testid="oar-worker-status"');
      expect(html).not.toContain('已连接');
      expect(html).toContain(`data-status="${status}"`);
    }
  });

  test('renders controller display items through OarStreamView in worker mode', () => {
    const html = renderView(streamState({ items: [assistantItem('任务已经完成')] }));
    expect(html).toContain('data-display-mode="worker"');
    expect(html).toContain('data-testid="oar-stream-assistant"');
    expect(html).toContain('任务已经完成');
  });

  test('renders the follow-up composer bound to the worker session', () => {
    const html = renderView(streamState());
    expect(html).toContain('data-testid="oar-worker-composer"');
    expect(html).toContain('aria-label="给这个任务补充说明"');
    expect(html).toContain('data-testid="oar-worker-send"');
  });

  test('renders exactly one Coordinator-style rounded composer that keeps its skin when send is disabled', () => {
    const html = renderView(streamState());
    expect(html.match(/data-slot="worker-stream-composer"/g)).toHaveLength(1);
    expect(html.match(/data-testid="oar-worker-composer"/g)).toHaveLength(1);
    const at = html.indexOf('data-slot="worker-stream-composer"');
    const start = html.lastIndexOf('<', at);
    const groupTag = html.slice(start, html.indexOf('>', at) + 1);
    expect(groupTag).toContain('rounded-(--radius-composer)');
    expect(groupTag).toContain('bg-(--composer-fill)');
    // The group's own dark field fill would otherwise win over the composer fill in dark mode.
    expect(groupTag).toContain('dark:bg-(--composer-fill)');
    expect(groupTag).toContain('shadow-(--shadow-composer)');
    // A disabled send button inside must not grey the field: only a disabled text control does.
    expect(groupTag).not.toMatch(/(?:^|[\s"])(?:dark:)?has-disabled:/);
  });

  test('offers load-older while older history remains', () => {
    const html = renderView(
      streamState({ items: [assistantItem('任务已经完成')], hasOlder: true }),
      '',
      'idle',
      () => {},
    );
    expect(html).toContain('data-testid="oar-stream-older"');
    expect(html).toContain('data-testid="oar-stream-load-older"');
    expect(html).toContain('加载更早');
  });

  test('hides load-older once the earliest page is loaded', () => {
    const html = renderView(streamState({ items: [assistantItem('任务已经完成')], hasOlder: false }));
    expect(html).not.toContain('data-testid="oar-stream-older"');
    expect(html).not.toContain('加载更早');
  });

  test('shows the loading label while an older page is in flight', () => {
    const html = renderView(
      streamState({
        items: [assistantItem('任务已经完成')],
        hasOlder: true,
        loadingOlder: true,
      }),
      '',
      'idle',
      () => {},
    );
    expect(html).toContain('正在加载更早的记录');
  });

  test('keeps a page loaded from older history visible past the window', () => {
    const items = [
      assistantItem('更早的记录', 1),
      ...Array.from({ length: 205 }, (_, index) => assistantItem(`记录 ${index + 100}`, index + 100)),
    ];
    const html = renderView(streamState({ items, olderLoaded: true }), '', 'idle', () => {});
    expect(html).toContain('data-oar-index="0"');
    expect(html).toContain('更早的记录');
  });

  test('shows a retryable notice when loading older history fails', () => {
    const html = renderView(
      streamState({
        items: [assistantItem('任务已经完成')],
        hasOlder: true,
        loadOlderError: '更早的记录未能读取',
      }),
      '',
      'idle',
      () => {},
    );
    expect(html).toContain('data-testid="oar-worker-older-error"');
    expect(html).toContain('未能加载，重试');
    expect(html).toContain('data-testid="oar-worker-older-retry"');
    expect(html).toContain('data-testid="failure-marker-detail"');
  });

  test('does not show the older-history error notice on a clean panel', () => {
    const html = renderView(
      streamState({ items: [assistantItem('任务已经完成')], hasOlder: true }),
      '',
      'idle',
      () => {},
    );
    expect(html).not.toContain('data-testid="oar-worker-older-error"');
  });

  test('shows the empty line only after loading settles', () => {
    expect(renderView(streamState({ status: 'loading' }))).not.toContain('暂无记录');
    expect(renderView(streamState({ status: 'live' }))).toContain('暂无记录');
  });

  test('keeps the failed state from claiming there are no records', () => {
    const html = renderView(streamState({ status: 'error', error: new Error('服务器不可用') }));
    expect(html).toContain('data-status="error"');
    expect(html).toContain('无法连接');
    expect(html).not.toContain('暂无记录');
  });

  test('keeps the send control at a touch target on coarse pointers', () => {
    expect(renderView(streamState())).toContain('pointer-coarse:size-11');
  });

  test('shows a calm rate-limited notice with a retry hint when asked', () => {
    const html = renderView(streamState(), '', 'idle', undefined, true);
    expect(html).toContain('data-testid="oar-worker-rate-limited"');
    expect(html).toContain('data-testid="oar-worker-rate-limited-label"');
    expect(html).toContain('已限流，请稍后重试。');
    expect(html).not.toContain('failure-marker-detail');
  });

  test('omits the rate-limited notice on a live panel', () => {
    expect(renderView(streamState())).not.toContain('data-testid="oar-worker-rate-limited"');
  });
});

describe('worker stream layout', () => {
  test('pins the composer to the bottom with a flexing scroll area and a fixed footer', () => {
    const html = renderView(streamState());
    expect(tagWith(html, 'oar-worker-stream-panel')).toContain('flex-1');
    expect(tagWith(html, 'oar-worker-stream-panel')).toContain('min-h-0');
    expect(tagWith(html, 'oar-worker-items')).toContain('min-h-0 flex-1 overflow-y-auto');
    const at = html.indexOf('data-slot="worker-stream-composer"');
    const composerTag = html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
    expect(composerTag).toContain('flex-none');
  });
});

describe('worker stream capability gating', () => {
  test('disables the follow-up composer when steer is unsupported', () => {
    const html = renderView(streamState({ capabilities: { steer: 'unsupported' } }));
    expect(tagWith(html, 'oar-worker-composer')).toContain('disabled=""');
    expect(tagWith(html, 'oar-worker-send')).toContain('disabled=""');
    expect(html).toContain('data-testid="oar-worker-steer-disabled"');
    expect(html).toContain('当前运行方式不支持追问');
  });

  test('keeps the composer active when the capability is unprobed', () => {
    const html = renderView(streamState({ capabilities: { steer: 'unprobed' } }));
    expect(tagWith(html, 'oar-worker-composer')).not.toContain('disabled=""');
    expect(html).not.toContain('data-testid="oar-worker-steer-disabled"');
  });

  test('says which side controls are unavailable with an honest reason', () => {
    const html = renderView(
      streamState({ capabilities: { abort: 'unsupported', resume: 'unsupported' } }),
    );
    const notice = tagWith(html, 'oar-worker-capability-disabled');
    expect(notice).toContain('data-operations="abort,resume"');
    expect(html).toContain('当前运行方式不支持停止与恢复');
    expect(html).not.toContain('data-testid="oar-worker-steer-disabled"');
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
      abort: 'unsupported',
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

  test('a page returned by loadOlder shows its prepended record in the panel', async () => {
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
    const html = renderView(handle.state);
    expect(html).toContain('data-oar-index="0"');
    expect(html).toContain('更早的记录');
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

describe('useOarWorkerComposer', () => {
  test('submits trimmed text and clears the draft on success', async () => {
    const { host } = installPresenceDom();
    const sendInput = vi.fn(async () => {});
    let composer: OarWorkerComposer | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ComposerProbe, {
          sendInput,
          onComposer: (next) => {
            composer = next;
          },
        }),
      );
    });

    await act(async () => {
      composer?.setDraft('  继续运行  ');
    });
    await act(async () => {
      composer?.submit();
    });

    expect(sendInput).toHaveBeenCalledWith('继续运行');
    expect(composer?.sendState).toBe('sent');
    expect(composer?.draft).toBe('');
  });

  test('keeps the draft and reports failure when the send rejects', async () => {
    const { host } = installPresenceDom();
    const sendInput = vi.fn(async () => {
      throw new Error('无法连接');
    });
    let composer: OarWorkerComposer | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ComposerProbe, {
          sendInput,
          onComposer: (next) => {
            composer = next;
          },
        }),
      );
    });

    await act(async () => {
      composer?.setDraft('重试一次');
    });
    await act(async () => {
      composer?.submit();
    });

    expect(composer?.sendState).toBe('failed');
    expect(composer?.draft).toBe('重试一次');
  });

  test('does not send an empty draft', async () => {
    const { host } = installPresenceDom();
    const sendInput = vi.fn(async () => {});
    let composer: OarWorkerComposer | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ComposerProbe, {
          sendInput,
          onComposer: (next) => {
            composer = next;
          },
        }),
      );
    });

    await act(async () => {
      composer?.submit();
    });

    expect(sendInput).not.toHaveBeenCalled();
    expect(composer?.sendState).toBe('idle');
  });
});
