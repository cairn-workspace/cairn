import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cloneElement,
  createContext,
  createElement as h,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useContext,
  useState,
} from 'react';
import type { Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { SidebarAccount } from '../src/board/sidebar-account.js';
import { FeedbackDialog } from '../src/components/feedback-dialog.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, type ElementNode, installDom , createHostRoot } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  }) =>
    h(
      PopoverCtx.Provider,
      { value: { open: open === true, ...(onOpenChange ? { onOpenChange } : {}) } },
      children,
    ),
  PopoverTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) => {
    const ctx = useContext(PopoverCtx);
    const onClick = () => ctx.onOpenChange?.(!ctx.open);
    if (isValidElement<Record<string, unknown>>(render)) {
      return cloneElement(render, { onClick }, children);
    }
    return h('button', { type: 'button', onClick }, children);
  },
  PopoverContent: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(PopoverCtx);
    return ctx.open ? h('div', { 'data-testid': 'popover-portal' }, children) : null;
  },
}));

const DialogCtx = createContext<{ open: boolean; onOpenChange?: (next: boolean) => void }>({
  open: false,
});

vi.mock('../src/components/ui/dialog.js', () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) =>
    h(
      DialogCtx.Provider,
      { value: { open: open === true, ...(onOpenChange ? { onOpenChange } : {}) } },
      children,
    ),
  DialogContent: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(DialogCtx);
    return ctx.open ? h('div', { role: 'dialog' }, children) : null;
  },
  DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) => {
    const ctx = useContext(DialogCtx);
    const onClick = () => ctx.onOpenChange?.(false);
    if (isValidElement<Record<string, unknown>>(render)) {
      return cloneElement(render, { onClick }, children);
    }
    return h('button', { type: 'button', onClick }, children);
  },
}));

vi.mock('../src/components/icon-tooltip.js', () => ({
  IconTooltip: ({ trigger, children }: { trigger?: ReactElement; children?: ReactNode }) =>
    trigger ? cloneElement(trigger, undefined, children) : children ?? null,
}));

vi.mock('../src/components/ui/button.js', () => ({
  Button: ({
    children,
    ref,
    ...props
  }: {
    children?: ReactNode;
    ref?: React.Ref<HTMLButtonElement>;
    [key: string]: unknown;
  }) => h('button', { type: 'button', ref, ...props }, children),
}));

vi.mock('../src/api/hooks.js', () => ({
  useSubmitFeedback: () => ({ isPending: false, mutate: vi.fn() }),
}));

let root: Root | null = null;
afterEach(() => {
  if (root !== null) {
    act(() => root!.unmount());
    root = null;
  }
});

function Harness() {
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackReturnFocus, setFeedbackReturnFocus] = useState<HTMLElement | undefined>(
    undefined,
  );
  return h(
    'div',
    null,
    h(SidebarAccount, {
      onFeedback: (opener?: HTMLElement) => {
        setFeedbackReturnFocus(opener);
        setFeedbackOpen(true);
      },
    }),
    h(FeedbackDialog, {
      open: feedbackOpen,
      onClose: () => setFeedbackOpen(false),
      route: '/',
      ...(feedbackReturnFocus !== undefined ? { returnFocusTo: feedbackReturnFocus } : {}),
    }),
  );
}

function mountHarness() {
  const { host } = installDom();
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0' },
    configurable: true,
  });
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  root = createHostRoot(host);
  act(() => {
    root!.render(
      <I18nProvider initialLocale="zh">
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/']}>
            <LiveDataContext.Provider
              value={{
                live: true,
                teamId: 'team_1',
                userName: 'Local Ian',
                user: { displayName: 'Local Ian', avatarUrl: null },
                instanceQuery: undefined,
              }}
            >
              <Harness />
            </LiveDataContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
  });
  return host;
}

function byTestId(host: ElementNode, id: string): ElementNode {
  const hit = descendants(host).find((el) => el.getAttribute('data-testid') === id);
  if (hit === undefined) throw new Error(`missing data-testid="${id}"`);
  return hit;
}

function clickEl(el: ElementNode) {
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const rawProps: unknown = propsKey ? Reflect.get(el, propsKey) : undefined;
  const onClick =
    typeof rawProps === 'object' && rawProps !== null
      ? Reflect.get(rawProps, 'onClick')
      : undefined;
  if (typeof onClick !== 'function') throw new Error('missing onClick handler');
  act(() => onClick());
}

describe('SidebarAccount dialog focus restoration', () => {
  test('restores focus to sidebar-account after closing the docs dialog', async () => {
    const host = mountHarness();
    const doc = host.ownerDocument!;
    const accountBtn = byTestId(host, 'sidebar-account');
    accountBtn.focus();
    clickEl(accountBtn);

    const docsItem = byTestId(host, 'sidebar-account-docs');
    docsItem.focus();
    clickEl(docsItem);

    doc.activeElement = doc.body;
    const closeBtn = descendants(host).find(
      (el) => el.tagName === 'BUTTON' && el.textContent === '关闭',
    );
    expect(closeBtn).toBeDefined();
    clickEl(closeBtn!);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(doc.activeElement?.getAttribute('data-testid')).toBe('sidebar-account');
    expect(doc.activeElement === accountBtn).toBe(true);
  });

  test('restores focus to sidebar-account after closing the feedback dialog', async () => {
    const host = mountHarness();
    const doc = host.ownerDocument!;
    const accountBtn = byTestId(host, 'sidebar-account');
    accountBtn.focus();
    clickEl(accountBtn);

    const feedbackItem = byTestId(host, 'sidebar-account-feedback');
    feedbackItem.focus();
    clickEl(feedbackItem);

    doc.activeElement = doc.body;
    const cancelBtn = descendants(host).find(
      (el) => el.tagName === 'BUTTON' && el.textContent === '取消',
    );
    expect(cancelBtn).toBeDefined();
    clickEl(cancelBtn!);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(doc.activeElement?.getAttribute('data-testid')).toBe('sidebar-account');
    expect(doc.activeElement === accountBtn).toBe(true);
  });
});
