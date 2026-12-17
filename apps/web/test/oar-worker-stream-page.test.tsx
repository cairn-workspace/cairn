import {
  EMPTY_STREAM_SUMMARY,
  foldStreamSummary,
  gitReceiptStreamPayload,
  type StreamRecord,
} from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { OAR_INSPECTOR_TAB_ORDER } from '../src/oar/inspector-container.js';
import type {
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
  OarWorkerStreamState,
} from '../src/oar/stream-controller.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';
import {
  OarWorkerStreamPageView,
  type OarWorkerStreamPageViewProps,
} from '../src/oar/worker-stream-page.js';
import { DocumentNode, descendants, ElementNode, installDom, TestEvent, TextNode } from './mini-dom.js';

// The page's conversation is the shared Coordinator one; its rendering has its own tests (worker-conversation.test.tsx),
// so here it is a leaf and the page's own chrome runs on the tiny DOM.
vi.mock('../src/chief/chief-conversation.js', () => ({
  ChiefConversation: () => createElement('div', { 'data-testid': 'chief-conversation' }),
  ChiefScrollProvider: ({ children }: { children: unknown }) => children,
  useMentionGroups: () => ({ todo: [], agent: [], project: [], skill: [], machine: [] }),
}));

/** The conversation reads the task's first records through the query cache. */
const withQueries = (children: ReactNode) =>
  createElement(QueryClientProvider, { client: new QueryClient(), children });

function tagOf(html: string, needle: string): string {
  const at = html.indexOf(needle);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

function renderView(props: Partial<OarWorkerStreamPageViewProps> = {}): string {
  return renderToStaticMarkup(
    withQueries(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(TooltipProvider, {
          children: createElement(OarWorkerStreamPageView, {
            sessionId: 'session-1',
            ...props,
          }),
        }),
      }),
    ),
  );
}

describe('OarWorkerStreamPageView inspector mount', () => {
  test('keeps the inspector closed by default, so the conversation is the only column', () => {
    const html = renderView();

    expect(html).toContain('data-route="oar-worker-stream"');
    expect(html).toContain('data-testid="chief-conversation"');
    expect(html).not.toContain('data-testid="oar-inspector"');
    expect(html).not.toContain('data-testid="oar-worker-inspector-section"');
    const head = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    expect(tagOf(head, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="false"',
    );
    expect(head).toContain('>详情<');
  });
});

describe('OarWorkerStreamPageView terminal session status', () => {
  test('shows the honest completed badge from injected session metadata', () => {
    const html = renderView({ sessionStatus: 'completed' });

    expect(html).toContain('data-testid="oar-worker-session-status"');
    expect(html).toContain('data-status="completed"');
    expect(html).toContain('已完成');
  });

  test('shows the honest failed badge from injected session metadata', () => {
    const html = renderView({ sessionStatus: 'failed' });

    expect(html).toContain('data-testid="oar-worker-session-status"');
    expect(html).toContain('data-status="failed"');
    expect(html).toContain('失败');
  });

  test('shows the honest rate-limited badge from injected session metadata', () => {
    const rateLimited = 'rate_limited' as unknown as OarWorkerStreamPageViewProps['sessionStatus'];
    const html = renderView({ sessionStatus: rateLimited });

    expect(html).toContain('data-testid="oar-worker-session-status"');
    expect(html).toContain('data-status="rate_limited"');
    expect(html).toContain('已限流');
  });

  test('omits the badge for non-terminal or missing status', () => {
    for (const sessionStatus of ['active', 'opening', 'warm_idle', 'disposed', null] as const) {
      expect(renderView({ sessionStatus })).not.toContain(
        'data-testid="oar-worker-session-status"',
      );
    }
    expect(renderView()).not.toContain('data-testid="oar-worker-session-status"');
  });
});

function emptyStreamState(sessionId = 'session-1'): OarWorkerStreamState {
  return {
    sessionId,
    status: 'live',
    afterSeq: 0,
    records: [],
    items: [],
    error: null,
  };
}

function terminalRecord(status: string, globalSeq = 1): StreamRecord {
  return {
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq,
    globalSeq,
    kind: status === 'rate_limited' ? 'error' : 'lifecycle',
    payload: { event: 'turn_ended', status },
  };
}

function fakeStreamController(sessionId = 'session-1') {
  let current = emptyStreamState(sessionId);
  const listeners = new Set<(state: OarWorkerStreamState) => void>();
  const noop = vi.fn();
  const controller: OarWorkerStreamController = {
    getState: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sendInput: vi.fn(async () => ({ clientMessageId: 'echo' })),
    loadOlder: noop,
    close: noop,
    dispose: noop,
  };
  return {
    controller,
    emit: (records: StreamRecord[]) => {
      current = {
        ...current,
        records,
        items: records.map(displayItemOfStreamRecord),
        summary: foldStreamSummary(EMPTY_STREAM_SUMMARY, records),
      };
      for (const listener of [...listeners]) listener(current);
    },
  };
}

let root: Root | undefined;
function mountHost(host: ElementNode): Root {
  return createRoot(host as unknown as HTMLElement);
}
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('OarWorkerStreamPageView inspector disclosure', () => {
  test('详情 in the page head opens the six-tab inspector beside the conversation and closes it', async () => {
    const document = new DocumentNode();
    for (const [name, value] of Object.entries({
      document,
      window: globalThis,
      HTMLElement: ElementNode,
      Element: ElementNode,
      Node: class Node {},
      Text: TextNode,
      SVGElement: class SVGElement {},
      HTMLIFrameElement: class HTMLIFrameElement {},
      Event: TestEvent,
      MouseEvent: TestEvent,
      PointerEvent: TestEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    })) {
      vi.stubGlobal(name, value);
    }
    const host = document.createElement('div');
    document.body.appendChild(host);
    const fake = fakeStreamController();
    root = mountHost(host);

    await act(async () => {
      root?.render(
        withQueries(
          createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarWorkerStreamPageView, {
                sessionId: 'session-1',
                createController: () => fake.controller,
              }),
            }),
          }),
        ),
      );
    });

    const toggle = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-inspector-toggle',
      );
    const section = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-inspector-section',
      );
    const tabs = () =>
      descendants(host).filter((node) => node.getAttribute('role') === 'tab');

    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(section() !== undefined).toBe(false);

    await act(async () => {
      flushSync(() => toggle()?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle()?.getAttribute('aria-controls')).toBe(section()?.getAttribute('id'));
    expect(tabs()).toHaveLength(4);
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      expect(
        descendants(host).some(
          (node) => node.getAttribute('data-testid') === `oar-inspector-tab-${tab}`,
        ),
      ).toBe(true);
    }
    const labels = tabs().map((node) => node.textContent);
    expect(labels).toEqual(['变更', '预览', '终端', '视口']);

    await act(async () => {
      flushSync(() => toggle()?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(section() !== undefined).toBe(false);
  });
});

describe('OarWorkerStreamPageView live terminal status', () => {
  test('transitions the badge from no status to a stream terminal status while open', async () => {
    const { host } = installDom();
    const fake = fakeStreamController();
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    root = mountHost(host);

    await act(async () => {
      root?.render(
        withQueries(
          createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarWorkerStreamPageView, {
                sessionId: 'session-1',
                createController: factory,
              }),
            }),
          }),
        ),
      );
    });

    const badge = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-session-status',
      );
    expect(badge()).toBeUndefined();

    await act(async () => {
      fake.emit([terminalRecord('completed')]);
    });
    expect(badge()?.getAttribute('data-status')).toBe('completed');
    expect(badge()?.textContent).toContain('已完成');

    await act(async () => {
      fake.emit([terminalRecord('rate_limited', 2)]);
    });
    expect(badge()?.getAttribute('data-status')).toBe('rate_limited');
    expect(badge()?.textContent).toContain('已限流');
  });

  test('resets stale streamTerminal status immediately when sessionId changes', async () => {
    const { host } = installDom();
    const fakeA = fakeStreamController('session-a');
    const fakeB = fakeStreamController('session-b');
    const factory = vi.fn((options: OarWorkerStreamControllerOptions) =>
      options.sessionId === 'session-a' ? fakeA.controller : fakeB.controller,
    );
    root = mountHost(host);

    const queryClient = new QueryClient();
    const renderSession = (sessionId: string) =>
      createElement(QueryClientProvider, {
        client: queryClient,
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, {
            children: createElement(OarWorkerStreamPageView, {
              sessionId,
              createController: factory,
            }),
          }),
        }),
      });

    await act(async () => {
      root?.render(renderSession('session-a'));
    });
    await act(async () => {
      fakeA.emit([terminalRecord('rate_limited', 1)]);
    });
    const badge = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-session-status',
      );
    expect(badge()?.getAttribute('data-status')).toBe('rate_limited');

    await act(async () => {
      root?.render(renderSession('session-b'));
    });
    expect(badge()).toBeUndefined();
  });

  test('renders a back link to /oar/sessions and wires localized inspector with git receipt files', async () => {
    const html = renderView({ sessionId: 'session-1', machineId: 'mac-mini' });
    expect(html).toContain('data-testid="oar-worker-back-link"');
    expect(html).toContain('href="/oar/sessions"');

    const { host } = installDom();
    const fake = fakeStreamController();
    root = mountHost(host);

    await act(async () => {
      root?.render(
        withQueries(
          createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarWorkerStreamPageView, {
                sessionId: 'session-1',
                machineId: 'mac-mini',
                createController: () => fake.controller,
              }),
            }),
          }),
        ),
      );
    });

    await act(async () => {
      fake.emit([
        {
          sessionId: 'session-1',
          runEpoch: 1,
          oarSeq: 0,
          at: 1,
          globalSeq: 1,
          kind: 'tool',
          payload: gitReceiptStreamPayload({
            branch: 'lane/demo',
            headSha: 'a'.repeat(40),
            ahead: 1,
            files: ['apps/web/src/oar/worker-stream-page.tsx'],
            pushed: true,
            reason: null,
          }),
        },
      ]);
    });

    const toggle = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'oar-worker-inspector-toggle',
    );
    await act(async () => {
      flushSync(() => toggle?.dispatchEvent(new TestEvent('click')));
      await import('../src/oar/inspector-diff-panel.js');
    });

    const sectionText =
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-inspector-section',
      )?.textContent ?? '';
    expect(sectionText).not.toContain('No changed files');
    expect(sectionText).toContain('worker-stream-page.tsx');
  });

  test('clears a stale mount-time completed badge when a same-epoch follow-up resumes', async () => {
    const { host } = installDom();
    const fake = fakeStreamController();
    root = mountHost(host);

    await act(async () => {
      root?.render(
        withQueries(
          createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarWorkerStreamPageView, {
                sessionId: 'session-1',
                sessionStatus: 'completed',
                createController: () => fake.controller,
              }),
            }),
          }),
        ),
      );
    });

    expect(
      descendants(host).some(
        (node) => node.getAttribute('data-testid') === 'oar-worker-session-status',
      ),
    ).toBe(true);

    await act(async () => {
      fake.emit([
        terminalRecord('completed', 1),
        {
          sessionId: 'session-1',
          runEpoch: 1,
          oarSeq: 1,
          at: 2,
          globalSeq: 2,
          kind: 'lifecycle',
          payload: { event: 'input_delivery', clientMessageId: 'cm-1', outcome: 'landed' },
        },
      ]);
    });

    expect(
      descendants(host).some(
        (node) => node.getAttribute('data-testid') === 'oar-worker-session-status',
      ),
    ).toBe(false);
  });
});
