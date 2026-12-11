import type { StreamRecord } from '@cairn/shared';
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
import {
  OarWorkerInspectorSection,
  type OarWorkerInspectorSectionProps,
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

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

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

function renderSection(props: Partial<OarWorkerInspectorSectionProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(TooltipProvider, {
        children: createElement(OarWorkerInspectorSection, props),
      }),
    }),
  );
}

describe('OarWorkerStreamPageView inspector mount', () => {
  test('keeps the inspector closed by default so the stream keeps focus', () => {
    const html = renderView();

    expect(html).toContain('data-route="oar-worker-stream"');
    expect(html).toContain('data-testid="chief-conversation"');
    expect(html).not.toContain('data-testid="oar-inspector"');
    expect(html).toContain('data-testid="oar-worker-inspector-toggle"');
    expect(tagOf(html, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="false"',
    );
  });

  test('opens onto OarInspectorContainer with all six tabs', () => {
    const html = renderSection({ defaultOpen: true });

    expect(html).toContain('data-testid="oar-inspector"');
    expect(count(html, 'role="tab"')).toBe(6);
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      expect(html).toContain(`data-testid="oar-inspector-tab-${tab}"`);
    }
    expect(tagOf(html, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="true"',
    );
    expect(html).toContain('aria-label="工具"');
    expect(html).toContain('>任务<');
    expect(html).toContain('>变更<');
    expect(html).toContain('>预览<');
    expect(html).toContain('>终端<');
    expect(html).toContain('>视口<');
    expect(html).toContain('>记忆<');
  });

  test('does not render the inspector when it starts closed', () => {
    const html = renderSection({ defaultOpen: false });

    expect(html).not.toContain('data-testid="oar-inspector"');
    expect(tagOf(html, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="false"',
    );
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

function emptyStreamState(): OarWorkerStreamState {
  return {
    sessionId: 'session-1',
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

function fakeStreamController() {
  let current = emptyStreamState();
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
      current = { ...current, records, items: [] };
      for (const listener of [...listeners]) listener(current);
    },
  };
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('OarWorkerInspectorSection disclosure', () => {
  test('the trigger toggles the inspector open and closed', async () => {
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
    root = createRoot(host as unknown as HTMLElement);

    await act(async () => {
      root?.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, {
            children: createElement(OarWorkerInspectorSection),
          }),
        }),
      );
    });

    const toggle = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-inspector-toggle',
      );
    const inspector = () =>
      descendants(host).find((node) => node.getAttribute('data-testid') === 'oar-inspector');
    const tabs = () =>
      descendants(host).filter((node) => node.getAttribute('role') === 'tab');

    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(inspector()).toBeUndefined();

    await act(async () => {
      flushSync(() => toggle()?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(inspector()).toBeDefined();
    expect(tabs()).toHaveLength(6);

    await act(async () => {
      flushSync(() => toggle()?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(inspector()).toBeUndefined();
  });
});

describe('OarWorkerStreamPageView live terminal status', () => {
  test('transitions the badge from no status to a stream terminal status while open', async () => {
    const { host } = installDom();
    const fake = fakeStreamController();
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    root = createRoot(host as unknown as HTMLElement);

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
});
