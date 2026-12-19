import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cloneElement,
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
} from 'react';
import type { Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { descendants, type ElementNode, installDom, createHostRoot, TestEvent } from './mini-dom.js';

const PopoverCtx = createContext<{ open: boolean; onOpenChange?: (next: boolean) => void }>({
  open: false,
});

vi.mock('../src/components/ui/popover.js', () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) => (
    <PopoverCtx.Provider value={{ open: open === true, onOpenChange }}>{children}</PopoverCtx.Provider>
  ),
  PopoverTrigger: ({
    render,
    children,
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
  }) => {
    const ctx = useContext(PopoverCtx);
    const onClick = () => ctx.onOpenChange?.(!ctx.open);
    return render !== undefined ? (
      cloneElement(render, { onClick }, children)
    ) : (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    );
  },
  PopoverContent: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
    useContext(PopoverCtx).open ? <div data-testid={testId}>{children}</div> : null,
}));

const DialogCtx = createContext(false);

vi.mock('../src/components/ui/dialog.js', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (
    <DialogCtx.Provider value={open === true}>{children}</DialogCtx.Provider>
  ),
  DialogContent: ({ children }: { children?: ReactNode }) =>
    useContext(DialogCtx) ? <div data-testid="dialog-content">{children}</div> : null,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BUTTON: 'dialog-btn',
  DialogShell: ({
    open = true,
    title,
    children,
    footer,
  }: {
    open?: boolean;
    title?: string;
    children?: ReactNode;
    footer?: ReactNode;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
        {footer}
      </div>
    ) : null,
}));

vi.mock('../src/components/ui/tooltip.js', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({
    render,
    children,
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
  }) => (render !== undefined ? cloneElement(render, {}, children) : <>{children}</>),
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

import { LiveDataContext } from '../src/api/provider.js';
import { AppSidebar } from '../src/board/app-sidebar.js';
import type { FixtureSet } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function createViewport(initialWidth: number) {
  let width = initialWidth;
  const listeners = new Map<string, Set<() => void>>();
  const evaluate = (query: string) => {
    const maxM = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (maxM !== null) return width <= Number(maxM[1]);
    const minM = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (minM !== null) return width >= Number(minM[1]);
    return false;
  };
  const matchMedia = (query: string) => ({
    media: query,
    get matches() {
      return evaluate(query);
    },
    addEventListener: (_: string, fn: () => void) => {
      const set = listeners.get(query) ?? new Set<() => void>();
      set.add(fn);
      listeners.set(query, set);
    },
    removeEventListener: (_: string, fn: () => void) => {
      listeners.get(query)?.delete(fn);
    },
  });
  const setWidth = async (nextWidth: number) => {
    width = nextWidth;
    await act(async () => {
      for (const set of listeners.values()) for (const fn of set) fn();
    });
  };
  return { matchMedia, setWidth };
}

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

const byTestId = (el: ElementNode, id: string) =>
  descendants(el).find((n) => n.getAttribute('data-testid') === id);

async function mountSidebar(initialWidth: number, url = '/app?pane=tasks') {
  const { host } = installDom();
  const viewport = createViewport(initialWidth);
  Object.assign(window, { matchMedia: viewport.matchMedia });
  Object.assign(navigator, { userAgent: 'Mozilla/5.0' });
  vi.stubGlobal('matchMedia', viewport.matchMedia);
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const fixture = { todos: [], now: Date.now() } as unknown as FixtureSet;

  root = createHostRoot(host);
  await act(async () => {
    root?.render(
      <I18nProvider initialLocale="zh">
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={[url]}>
            <LiveDataContext.Provider
              value={{
                live: false,
                teamId: undefined,
                userName: 'Local Ian',
                user: { displayName: 'Local Ian', avatarUrl: null },
                instanceQuery: undefined,
              }}
            >
              <AppSidebar fixture={fixture} searchPanel={false} />
            </LiveDataContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
  });
  return { host, viewport };
}

async function openAccountItem(host: ElementNode, testId: string) {
  const trigger = byTestId(host, 'sidebar-account');
  expect(trigger).toBeDefined();
  await act(async () => { trigger?.dispatchEvent(new TestEvent('click')); });
  const item = byTestId(host, testId);
  expect(item).toBeDefined();
  await act(async () => { item?.dispatchEvent(new TestEvent('click')); });
}

describe('AppSidebar dialog persistence across layout transitions', () => {
  test('keeps Docs dialog open when sidebar auto-retreats to collapsed at <=1280px', async () => {
    const { host, viewport } = await mountSidebar(1440, '/app?pane=tasks');
    expect(
      descendants(host).find((n) => n.tagName === 'ASIDE')?.getAttribute('data-collapsed'),
    ).not.toBe('true');

    await openAccountItem(host, 'sidebar-account-docs');
    expect(byTestId(host, 'shortcut-list')).toBeDefined();

    await viewport.setWidth(1200);
    expect(
      descendants(host).find((n) => n.tagName === 'ASIDE')?.getAttribute('data-collapsed'),
    ).toBe('true');
    expect(byTestId(host, 'shortcut-list')).toBeDefined();
  });

  test('keeps Docs and Feedback dialogs open when crossing the 640px narrow breakpoint', async () => {
    const { host, viewport } = await mountSidebar(1440, '/app?pane=tasks');

    await openAccountItem(host, 'sidebar-account-docs');
    expect(byTestId(host, 'shortcut-list')).toBeDefined();

    await viewport.setWidth(500);
    expect(byTestId(host, 'shortcut-list')).toBeDefined();

    const closeBtn = descendants(host).find(
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === '关闭',
    );
    expect(closeBtn).toBeDefined();
    await act(async () => { closeBtn?.dispatchEvent(new TestEvent('click')); });
    expect(byTestId(host, 'shortcut-list')).toBeUndefined();

    await viewport.setWidth(1440);
    await openAccountItem(host, 'sidebar-account-feedback');
    expect(byTestId(host, 'feedback-textarea')).toBeDefined();

    await viewport.setWidth(500);
    expect(byTestId(host, 'feedback-textarea')).toBeDefined();
  });
});
