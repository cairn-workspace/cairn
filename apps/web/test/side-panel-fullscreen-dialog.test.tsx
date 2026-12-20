import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { getTabbableElements, trapDialogTab } from '../src/components/focus-trap.js';
import { SidePanel } from '../src/components/side-panel.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderSidePanel(props: { maximized: boolean; hidden?: boolean }) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(
        SidePanel,
        {
          label: 'sample-preview.html',
          onDismiss: () => {},
          maximized: props.maximized,
          hidden: props.hidden ?? false,
          testId: 'artifact-panel',
          children: createElement('button', { type: 'button', 'data-panel-close': '' }, 'Close'),
        },
      ),
    }),
  );
}

function makeFakeEl(name: string, options?: { tabIndex?: number; hidden?: boolean }) {
  const el = {
    name,
    tabIndex: options?.tabIndex ?? 0,
    offsetParent: options?.hidden ? null : {},
    focused: false,
    focus: vi.fn(() => {
      fakeDoc.activeElement = el;
    }),
    hasAttribute: () => false,
    closest: (sel: string) => (options?.hidden && sel.includes('hidden') ? el : null),
    getClientRects: () => (options?.hidden ? [] : [{ width: 40, height: 24 }]),
  };
  return el;
}

const fakeDoc = { activeElement: null as unknown };

describe('SidePanel fullscreen dialog semantics (#5932)', () => {
  it('renders role=dialog, aria-modal=true, aria-label, and tabIndex=-1 only when maximized and visible', () => {
    const docked = renderSidePanel({ maximized: false });
    expect(docked).toContain('<aside');
    expect(docked).not.toContain('role="dialog"');
    expect(docked).not.toContain('aria-modal="true"');

    const fullscreen = renderSidePanel({ maximized: true });
    expect(fullscreen).toContain('role="dialog"');
    expect(fullscreen).toContain('aria-modal="true"');
    expect(fullscreen).toContain('aria-label="sample-preview.html"');
    expect(fullscreen).toContain('tabindex="-1"');
    expect(fullscreen).toContain('data-maximized="true"');

    const hiddenFullscreen = renderSidePanel({ maximized: true, hidden: true });
    expect(hiddenFullscreen).not.toContain('role="dialog"');
    expect(hiddenFullscreen).not.toContain('aria-modal="true"');
  });

  it('traps Tab and Shift+Tab within dialog elements and captures outside focus when enabled', () => {
    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    try {
      const first = makeFakeEl('first');
      const hidden = makeFakeEl('hidden', { hidden: true });
      const last = makeFakeEl('last');
      const outside = makeFakeEl('outside');
      const root = {
        ...makeFakeEl('root', { tabIndex: -1 }),
        contains: (target: unknown) => target === root || target === first || target === last,
        querySelectorAll: () => [first, hidden, last],
      };

      (globalThis as { document: unknown }).document = fakeDoc;
      (globalThis as { Node: unknown }).Node = Object;

      expect(getTabbableElements(root as unknown as HTMLElement)).toEqual([first, last]);

      // Tab forward from last wraps to first
      fakeDoc.activeElement = last;
      const forward = { key: 'Tab', shiftKey: false, target: last, preventDefault: vi.fn() };
      trapDialogTab(root as unknown as HTMLElement, forward as unknown as KeyboardEvent, () => false);
      expect(forward.preventDefault).toHaveBeenCalledOnce();
      expect(first.focus).toHaveBeenCalledOnce();
      expect(fakeDoc.activeElement).toBe(first);

      // Shift+Tab backward from first wraps to last
      const backward = { key: 'Tab', shiftKey: true, target: first, preventDefault: vi.fn() };
      trapDialogTab(root as unknown as HTMLElement, backward as unknown as KeyboardEvent, () => false);
      expect(backward.preventDefault).toHaveBeenCalledOnce();
      expect(last.focus).toHaveBeenCalledOnce();
      expect(fakeDoc.activeElement).toBe(last);

      // Tab from outside element is pulled into first when captureOutside=true
      fakeDoc.activeElement = outside;
      const fromOutside = { key: 'Tab', shiftKey: false, target: outside, preventDefault: vi.fn() };
      trapDialogTab(
        root as unknown as HTMLElement,
        fromOutside as unknown as KeyboardEvent,
        () => false,
        { captureOutside: true },
      );
      expect(fromOutside.preventDefault).toHaveBeenCalledOnce();
      expect(fakeDoc.activeElement).toBe(first);

      // Yields when a higher layer is open above the dialog
      fakeDoc.activeElement = last;
      const yielded = { key: 'Tab', shiftKey: false, target: last, preventDefault: vi.fn() };
      trapDialogTab(root as unknown as HTMLElement, yielded as unknown as KeyboardEvent, () => true);
      expect(yielded.preventDefault).not.toHaveBeenCalled();
    } finally {
      (globalThis as { document: unknown }).document = prevDoc;
      (globalThis as { Node: unknown }).Node = prevNode;
    }
  });
});
