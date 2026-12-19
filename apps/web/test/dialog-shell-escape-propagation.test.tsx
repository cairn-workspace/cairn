import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDom } from './mini-dom.js';

vi.mock('../src/i18n/provider.js', () => ({
  useI18n: () => ({ t: (text: string) => text, locale: 'zh', setLocale: vi.fn() }),
}));

vi.mock('@base-ui/react/dialog', () => ({
  Dialog: {
    Root: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Portal: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Backdrop: () => <div data-slot="dialog-overlay" />,
    Popup: ({ children }: { children?: ReactNode }) => <div data-slot="dialog-content">{children}</div>,
  },
}));

import { DialogShell } from '../src/components/ui/dialog-shell.js';

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  vi.useRealTimers();
});

describe('DialogShell viewportRoot Escape consumption (#5841)', () => {
  it('consumes Escape with preventDefault and stopPropagation so window keymap does not double-dismiss', () => {
    vi.useFakeTimers();
    installDom();

    const docListeners = new Map<string, Set<EventListener>>();
    const winListeners = new Map<string, Set<EventListener>>();
    const fakeLayer = { id: 'layer-1' };

    Object.defineProperty(globalThis, 'CSS', {
      value: { escape: (value: string) => value },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(document, 'addEventListener', {
      value: (type: string, fn: EventListener) => {
        const set = docListeners.get(type) ?? new Set<EventListener>();
        set.add(fn);
        docListeners.set(type, set);
      },
      configurable: true,
    });
    Object.defineProperty(document, 'removeEventListener', {
      value: (type: string, fn: EventListener) => {
        docListeners.get(type)?.delete(fn);
      },
      configurable: true,
    });
    Object.defineProperty(document, 'querySelector', {
      value: () => fakeLayer,
      configurable: true,
    });
    Object.defineProperty(document, 'querySelectorAll', {
      value: () => [fakeLayer],
      configurable: true,
    });
    Object.defineProperty(window, 'addEventListener', {
      value: (type: string, fn: EventListener) => {
        const set = winListeners.get(type) ?? new Set<EventListener>();
        set.add(fn);
        winListeners.set(type, set);
      },
      configurable: true,
    });
    Object.defineProperty(window, 'setTimeout', {
      value: globalThis.setTimeout,
      configurable: true,
    });
    Object.defineProperty(window, 'clearTimeout', {
      value: globalThis.clearTimeout,
      configurable: true,
    });
    Object.defineProperty(window, 'removeEventListener', {
      value: (type: string, fn: EventListener) => {
        winListeners.get(type)?.delete(fn);
      },
      configurable: true,
    });

    const onViewportDialogClose = vi.fn();
    const onAlertDialogDismiss = vi.fn();

    window.addEventListener('keydown', (event: Event) => {
      if (event.defaultPrevented) return;
      if ('key' in event && event.key === 'Escape') onAlertDialogDismiss();
    });

    root = createRoot(document.body);
    act(() => {
      root?.render(
        <DialogShell title="Search" open={true} viewportRoot={true} onClose={onViewportDialogClose}>
          <div>body</div>
        </DialogShell>,
      );
    });
    act(() => {
      vi.advanceTimersByTime(10);
    });

    let stopped = false;
    const esc = new Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(esc, 'key', { value: 'Escape' });
    const origStop = esc.stopPropagation.bind(esc);
    Object.defineProperty(esc, 'stopPropagation', {
      value: () => {
        stopped = true;
        origStop();
      },
    });

    act(() => {
      for (const listener of docListeners.get('keydown') ?? []) listener(esc);
      if (!stopped) {
        for (const listener of winListeners.get('keydown') ?? []) listener(esc);
      }
    });

    expect(onViewportDialogClose).toHaveBeenCalledTimes(1);
    expect(esc.defaultPrevented).toBe(true);
    expect(stopped).toBe(true);
    expect(onAlertDialogDismiss).toHaveBeenCalledTimes(0);
  });
});
