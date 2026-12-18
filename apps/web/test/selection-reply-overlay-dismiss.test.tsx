import { act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { descendants, ElementNode, installDom, TestEvent } from './mini-dom.js';

vi.mock('@base-ui/react/popover', () => ({
  Popover: {
    Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-mock-popover-root': '' }, children) : null,
    Portal: ({ children }: { children?: ReactNode }) =>
      h('div', { 'data-mock-popover-portal': '' }, children),
    Positioner: ({ children }: { children?: ReactNode }) =>
      h('div', { 'data-mock-popover-positioner': '' }, children),
    Popup: ({
      children,
      ref,
      onKeyDown,
      initialFocus: _i,
      finalFocus: _f,
      ...rest
    }: {
      children?: ReactNode;
      ref?: (node: HTMLDivElement | null) => void;
      onKeyDown?: (event: unknown) => void;
      [key: string]: unknown;
    }) => h('div', { ref, onKeyDown, ...rest }, children),
  },
}));
vi.mock('../src/components/ui/popover.js', () => ({
  Popover: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? h('div', { 'data-mock-popover': '' }, children) : null,
}));
vi.mock('../src/components/icon-tooltip.js', () => ({
  IconTooltip: ({ trigger, children }: { trigger: ReactNode; children?: ReactNode }) =>
    h('span', null, trigger, children),
}));
vi.mock('../src/components/ui/button.js', () => ({
  Button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) =>
    h('button', props, children),
}));
vi.mock('../src/components/ui/textarea.js', () => ({
  Textarea: ({
    ref,
    ...props
  }: {
    ref?: (node: HTMLTextAreaElement | null) => void;
    [key: string]: unknown;
  }) => h('textarea', { ref, ...props }),
}));
vi.mock('../src/i18n/provider.js', () => ({ useI18n: () => ({ t: (s: string) => s }) }));
vi.mock('../src/keymap/keymap.js', () => ({ useKeyCommand: () => {} }));
vi.mock('../src/coordinator/quote-mark.js', () => ({ useQuoteMarks: () => {} }));

import { REPLY_SOURCE_ATTR } from '../src/coordinator/reply-source-highlight.js';
import { SelectionReply } from '../src/coordinator/selection-reply.js';

function setupHarness() {
  const { host } = installDom();
  const doc = host.ownerDocument!;
  Object.assign(window, {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
  });
  const observers: Array<{ targets: Set<ElementNode>; callback: () => void }> = [];
  class FakeMutationObserver {
    private readonly entry: { targets: Set<ElementNode>; callback: () => void };
    constructor(callback: () => void) {
      this.entry = { targets: new Set(), callback };
      observers.push(this.entry);
    }
    observe(target: ElementNode) {
      this.entry.targets.add(target);
    }
    disconnect() {
      this.entry.targets.clear();
    }
  }
  vi.stubGlobal('MutationObserver', FakeMutationObserver);
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  const origMatches = ElementNode.prototype.matches;
  const matchesSpy = vi.spyOn(ElementNode.prototype, 'matches').mockImplementation(function (
    this: ElementNode,
    selector: string,
  ) {
    const bareAttr = /^\[([^=\]]+)\]$/.exec(selector);
    if (bareAttr !== null) return this.attributes.has(bareAttr[1]!);
    return origMatches.call(this, selector);
  });

  const bgHost = doc.createElement('div');
  const conversation = doc.createElement('div');
  const sourceEl = doc.createElement('div');
  sourceEl.setAttribute(REPLY_SOURCE_ATTR, 'msg-1');
  sourceEl.getBoundingClientRect = () =>
    ({ top: 100, bottom: 140, left: 0, right: 300, width: 300, height: 40 }) as DOMRect;
  conversation.getBoundingClientRect = () =>
    ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 }) as DOMRect;
  conversation.appendChild(sourceEl);
  bgHost.appendChild(conversation);
  doc.body.appendChild(bgHost);

  const removeAllRanges = vi.fn();
  const fakeRange = {
    startContainer: sourceEl,
    endContainer: sourceEl,
    cloneRange() {
      return fakeRange;
    },
    getBoundingClientRect: () =>
      ({ top: 100, bottom: 120, left: 10, right: 120, width: 110, height: 20 }) as DOMRect,
  };

  let selectionActive = true;
  Object.assign(doc, {
    getSelection: () => ({
      rangeCount: selectionActive ? 1 : 0,
      isCollapsed: !selectionActive,
      getRangeAt: () => fakeRange,
      toString: () => (selectionActive ? 'selected reply quote' : ''),
      removeAllRanges: removeAllRanges.mockImplementation(() => {
        selectionActive = false;
      }),
    }),
    createTreeWalker: () => ({ nextNode: () => null }),
  });

  const mountHost: unknown = host;
  const containerEl: unknown = conversation;
  const root: Root = createRoot(mountHost as Element);
  act(() => {
    root.render(
      h(SelectionReply, {
        containerRef: { current: containerEl as HTMLElement },
        enabled: true,
        onAddQuote: vi.fn(),
        onSendQuote: vi.fn(),
      }),
    );
  });

  return {
    doc,
    triggerSelection() {
      selectionActive = true;
      act(() => {
        sourceEl.dispatchEvent(new TestEvent('pointerdown'));
        sourceEl.dispatchEvent(new TestEvent('pointerup'));
      });
    },
    findByTestId(testId: string) {
      return descendants(host).find((node) => node.getAttribute('data-testid') === testId) ?? null;
    },
    setInert(value: boolean) {
      if (value) bgHost.setAttribute('inert', '');
      else bgHost.removeAttribute('inert');
      act(() => {
        for (const entry of observers) {
          if (entry.targets.has(bgHost)) entry.callback();
        }
      });
    },
    removeAllRanges,
    cleanup() {
      act(() => root.unmount());
      matchesSpy.mockRestore();
    },
  };
}

let activeCleanup: (() => void) | null = null;
afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
  vi.unstubAllGlobals();
});

describe('SelectionReply overlay dismissal', () => {
  it('dismisses when focus moves into a modal dialog outside the popover', () => {
    const s = setupHarness();
    activeCleanup = s.cleanup;
    s.triggerSelection();
    expect(s.findByTestId('selection-quote-box') !== null).toBe(true);

    const dialog = s.doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const input = s.doc.createElement('input');
    dialog.appendChild(input);
    s.doc.body.appendChild(dialog);
    act(() => {
      input.dispatchEvent(new TestEvent('focusin'));
    });

    expect(s.findByTestId('selection-quote-box') === null).toBe(true);
    expect(s.removeAllRanges).toHaveBeenCalled();
  });

  it('dismisses when an ancestor becomes inert', () => {
    const s = setupHarness();
    activeCleanup = s.cleanup;
    s.triggerSelection();
    expect(s.findByTestId('selection-quote-box') !== null).toBe(true);

    s.setInert(true);

    expect(s.findByTestId('selection-quote-box') === null).toBe(true);
    expect(s.removeAllRanges).toHaveBeenCalled();
  });

  it('refuses to open while an ancestor is already inert', () => {
    const s = setupHarness();
    activeCleanup = s.cleanup;
    s.setInert(true);
    s.triggerSelection();
    expect(s.findByTestId('selection-quote-box') === null).toBe(true);
  });

  it('dismisses when Escape is pressed on the submit button inside the popup', () => {
    const s = setupHarness();
    activeCleanup = s.cleanup;
    s.triggerSelection();
    const submitBtn = s.findByTestId('selection-quote-submit');
    expect(submitBtn !== null).toBe(true);

    act(() => {
      submitBtn!.dispatchEvent(new TestEvent('keydown', { key: 'Escape' }));
    });

    expect(s.findByTestId('selection-quote-box') === null).toBe(true);
  });
  it('keeps the quote box open when focus moves between controls inside the popup', () => {
    const s = setupHarness();
    activeCleanup = s.cleanup;
    s.triggerSelection();
    const submitBtn = s.findByTestId('selection-quote-submit');
    expect(submitBtn !== null).toBe(true);

    act(() => {
      submitBtn!.dispatchEvent(new TestEvent('focusin'));
    });

    expect(s.findByTestId('selection-quote-box') !== null).toBe(true);
  });
});
