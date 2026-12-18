import { readFileSync } from 'node:fs';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@base-ui/react/popover', () => {
  const passThrough =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (
          key === 'anchor' ||
          key === 'positionMethod' ||
          key === 'side' ||
          key === 'align' ||
          key === 'sideOffset' ||
          key === 'collisionPadding' ||
          key === 'collisionBoundary' ||
          key === 'initialFocus' ||
          key === 'finalFocus'
        ) {
          continue;
        }
        clean[key] = value;
      }
      return h(tag, clean, children);
    };
  return {
    Popover: {
      Root: ({ children, open = true }: { children?: ReactNode; open?: boolean }) =>
        open ? h('div', { 'data-mock-popover': 'true' }, children) : null,
      Portal: ({ children }: { children?: ReactNode }) => children ?? null,
      Positioner: passThrough('div'),
      Popup: passThrough('div'),
      Trigger: passThrough('button'),
    },
  };
});

vi.mock('../src/components/icon-tooltip.js', () => ({
  IconTooltip: ({ trigger, children }: { trigger: ReactNode; children?: ReactNode }) =>
    h('span', null, trigger, children),
}));

vi.mock('../src/components/ui/button.js', () => ({
  Button: ({ children, variant: _v, size: _s, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    h('button', rest, children),
}));

import { REPLY_SOURCE_ATTR } from '../src/coordinator/reply-source-highlight.js';
import { SelectionReply } from '../src/coordinator/selection-reply.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function findByTestId(node: Node | null | undefined, testId: string): Element | null {
  if (node == null) return null;
  if ('getAttribute' in node && typeof node.getAttribute === 'function') {
    if (node.getAttribute('data-testid') === testId) return node as Element;
  }
  const list = node.childNodes;
  for (let i = 0; i < list.length; i += 1) {
    const found = findByTestId(list[i], testId);
    if (found !== null) return found;
  }
  return null;
}

function setupSelectionDom() {
  installDom();
  const host = document.createElement('div');
  document.body.appendChild(host);
  if (typeof (globalThis as { NodeFilter?: unknown }).NodeFilter === 'undefined') {
    (globalThis as { NodeFilter?: { SHOW_TEXT: number } }).NodeFilter = { SHOW_TEXT: 4 };
  }
  Object.defineProperty(document, 'createTreeWalker', {
    configurable: true,
    value: () => ({ nextNode: () => null }),
  });

  let connected = true;
  const container = document.createElement('div');
  const source = document.createElement('div');
  source.setAttribute(REPLY_SOURCE_ATTR, 'msg-project-1');
  source.textContent = 'Alpha release checklist for Demo Web App';
  container.appendChild(source);
  host.appendChild(container);

  Object.defineProperty(container, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top: 40, bottom: 700, left: 0, right: 800, width: 800, height: 660 }),
  });
  Object.defineProperty(source, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      connected
        ? { top: 120, bottom: 140, left: 40, right: 220, width: 180, height: 20 }
        : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 },
  });
  Object.defineProperty(source, 'closest', {
    configurable: true,
    value: (sel: string) => (sel === `[${REPLY_SOURCE_ATTR}]` ? source : null),
  });

  Object.defineProperty(source, 'isConnected', {
    configurable: true,
    get: () => connected,
  });

  const range = {
    collapsed: false,
    commonAncestorContainer: source,
    startContainer: source,
    endContainer: source,
    toString: () => 'Alpha release checklist',
    cloneRange: () => range,
    getBoundingClientRect: () =>
      connected
        ? { top: 120, bottom: 140, left: 40, right: 220, width: 180, height: 20 }
        : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 },
  };

  let collapsed = false;
  Object.defineProperty(document, 'getSelection', {
    configurable: true,
    value: () => ({
      isCollapsed: collapsed,
      rangeCount: collapsed ? 0 : 1,
      getRangeAt: () => range,
      removeAllRanges: () => {
        collapsed = true;
      },
    }),
  });

  return {
    host,
    container,
    detachMessage: () => {
      connected = false;
      if (source.parentNode === container) container.removeChild(source);
    },
  };
}

function triggerMouseSelect() {
  const down = new Event('pointerdown', { bubbles: true });
  Object.defineProperty(down, 'pointerType', { value: 'mouse' });
  document.dispatchEvent(down);
  const up = new Event('pointerup', { bubbles: true });
  Object.defineProperty(up, 'pointerType', { value: 'mouse' });
  document.dispatchEvent(up);
}

describe('SelectionReply resets on conversation switch and detached source (#5578)', () => {
  it('dismisses the open quote box when resetKey changes and never submits a cross-conversation quote', () => {
    const { host, container } = setupSelectionDom();
    const containerRef = { current: container };
    const onAddQuote = vi.fn();
    const onSendQuote = vi.fn();

    const mount = (resetKey: string) =>
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(SelectionReply, {
          containerRef,
          enabled: true,
          resetKey,
          onAddQuote,
          onSendQuote,
        }),
      });

    const root = createRoot(host);
    act(() => root.render(mount('project:demo:thread-1')));
    act(() => triggerMouseSelect());

    expect(findByTestId(host, 'selection-quote-box') !== null).toBe(true);

    act(() => root.render(mount('chief:thread-root')));

    expect(findByTestId(host, 'selection-quote-box') !== null).toBe(false);
    expect(onAddQuote).not.toHaveBeenCalled();
    expect(onSendQuote).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it('hides the quote box when its source element detaches from the conversation DOM', () => {
    const { host, container, detachMessage } = setupSelectionDom();
    const containerRef = { current: container };
    const onAddQuote = vi.fn();
    const onSendQuote = vi.fn();

    const mount = () =>
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(SelectionReply, {
          containerRef,
          enabled: true,
          resetKey: 'project:demo:thread-1',
          onAddQuote,
          onSendQuote,
        }),
      });

    const root = createRoot(host);
    act(() => root.render(mount()));
    act(() => triggerMouseSelect());

    expect(findByTestId(host, 'selection-quote-box') !== null).toBe(true);

    detachMessage();
    act(() => root.render(mount()));

    expect(findByTestId(host, 'selection-quote-box') !== null).toBe(false);

    act(() => root.unmount());
  });

  it('keys and resets SelectionReply by conversation scope in ChiefConversation', () => {
    const src = readFileSync(
      new URL('../src/coordinator/chief-conversation.tsx', import.meta.url),
      'utf8',
    );
    expect(src).toMatch(
      /<SelectionReply[\s\S]{0,160}resetKey=\{`\$\{draftScope\}:\$\{streamKey\}`\}/,
    );
  });
});
