import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ComponentProps, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { ProfileHeader } from '../src/components/profile-card.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, ElementNode, installDom, TestEvent } from './mini-dom.js';

const mockPatchUserMutate = vi.fn();
const mockPatchUserMutateAsync = vi.fn();
const mockToastError = vi.fn();

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  return {
    ...actual,
    useApiMutations: () => ({
      patchUser: { mutate: mockPatchUserMutate, mutateAsync: mockPatchUserMutateAsync, isPending: false },
    }),
  };
});
vi.mock('../src/components/ui/toaster.js', () => ({
  toastError: (...args: unknown[]) => mockToastError(...args),
}));
vi.mock('../src/pages/shell.js', () => ({
  PageShell: ({ children }: { children?: ReactNode }) => h('div', null, children),
}));
vi.mock('../src/components/ui/input.js', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    h('input', { ...props, onInput: onChange as ComponentProps<'input'>['onInput'] }),
}));

const { AccountPage } = await import('../src/routes/account-page.js');

if (!('ResizeObserver' in globalThis)) {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: class { observe() {} unobserve() {} disconnect() {} },
  });
}
if (!('getAttributeNames' in ElementNode.prototype)) {
  Object.defineProperty(ElementNode.prototype, 'getAttributeNames', {
    value(this: ElementNode) { return [...this.attributes.keys()]; },
  });
}

let root: Root | null = null;
afterEach(async () => {
  if (root) {
    await act(async () => { root?.unmount(); });
    root = null;
  }
  mockPatchUserMutate.mockReset();
  mockPatchUserMutateAsync.mockReset();
  mockToastError.mockReset();
});

const findButton = (host: ElementNode, text: string) =>
  descendants(host).find((n) => n.tagName === 'BUTTON' && n.textContent.trim() === text);
const findInput = (host: ElementNode, label: string) =>
  descendants(host).find((n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === label);
const isDisabled = (el: ElementNode | undefined) =>
  Boolean(el && (el.getAttribute('disabled') !== null || Reflect.get(el, 'disabled') === true));

async function clickEl(el: ElementNode | undefined): Promise<void> {
  expect(el).toBeDefined();
  await act(async () => { el?.dispatchEvent(new TestEvent('click')); });
}

async function setInputValue(input: ElementNode | undefined, value: string): Promise<void> {
  expect(input).toBeDefined();
  if (!input) return;
  if (!input.type) input.type = 'text';
  const prev = input.value;
  input.value = value;
  const tracker = Reflect.get(input, '_valueTracker');
  if (tracker && typeof tracker === 'object' && 'setValue' in tracker && typeof tracker.setValue === 'function') tracker.setValue(prev);
  await act(async () => { input.dispatchEvent(new TestEvent('input')); });
  expect(input.value).toBe(value);
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('ProfileHeader & AccountPage rename saving guard (#5777)', () => {
  it('disables Save while onRename is pending, prevents double submit, and keeps draft on rejection', async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const onRename = vi
      .fn<(next: string) => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSecond = resolve; }));

    const { host } = installDom();
    root = createRoot(host as never);
    await act(async () => {
      root?.render(
        h(I18nProvider, {
          initialLocale: 'zh',
          children: h(ProfileHeader, { avatar: h('span', null, 'A'), name: 'Initial User', onRename }),
        }),
      );
    });

    await clickEl(findButton(host, '编辑名称'));
    await setInputValue(findInput(host, '名称'), 'SlowNet QA User');
    await clickEl(findButton(host, '保存'));

    const saveBtnDuringFlight = findButton(host, '保存');
    expect(saveBtnDuringFlight).toBeDefined();
    expect(isDisabled(saveBtnDuringFlight)).toBe(true);
    await clickEl(saveBtnDuringFlight);
    const cancelBtnDuringFlight = findButton(host, '取消');
    expect(isDisabled(cancelBtnDuringFlight)).toBe(true);
    await clickEl(cancelBtnDuringFlight);
    expect(isDisabled(findInput(host, '名称'))).toBe(true);
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('SlowNet QA User');
    expect(findInput(host, '名称')).toBeDefined();

    rejectFirst(new Error('HTTP 500'));
    await flushMicrotasks();

    const inputAfterFailure = findInput(host, '名称');
    expect(inputAfterFailure).toBeDefined();
    expect(inputAfterFailure?.value).toBe('SlowNet QA User');
    const saveBtnAfterFailure = findButton(host, '保存');
    expect(isDisabled(saveBtnAfterFailure)).toBe(false);

    await clickEl(saveBtnAfterFailure);
    expect(onRename).toHaveBeenCalledTimes(2);
    resolveSecond();
    await flushMicrotasks();
    expect(findInput(host, '名称')).toBeUndefined();
  });

  it('AccountPage commitName awaits patchUser.mutateAsync and keeps draft on 500 failure', async () => {
    let rejectPatch!: (err: Error) => void;
    mockPatchUserMutateAsync.mockImplementationOnce(
      (_body: unknown, opts?: { onError?: (err: Error) => void }) =>
        new Promise<void>((_, reject) => {
          rejectPatch = (err: Error) => { opts?.onError?.(err); reject(err); };
        }),
    );

    const { host } = installDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host as never);
    await act(async () => {
      root?.render(
        h(QueryClientProvider, { client: qc },
          h(MemoryRouter, { initialEntries: ['/app/account'] },
            h(LiveDataContext.Provider, {
              value: { live: true, teamId: 'team-1', user: { id: 'u-1', displayName: 'xmon', avatarUrl: null, locale: 'zh' } } as never,
            }, h(I18nProvider, { initialLocale: 'zh', children: h(AccountPage) })),
          ),
        ),
      );
    });

    await clickEl(findButton(host, '编辑名称'));
    await setInputValue(findInput(host, '名称'), 'SlowNet QA User');
    await clickEl(findButton(host, '保存'));
    expect(findInput(host, '名称')).toBeDefined();
    await clickEl(findButton(host, '保存'));

    expect(mockPatchUserMutate).not.toHaveBeenCalled();
    expect(mockPatchUserMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockPatchUserMutateAsync.mock.calls[0]?.[0]).toEqual({ displayName: 'SlowNet QA User' });

    rejectPatch(new Error('HTTP 500'));
    await flushMicrotasks();

    const inputAfterFailure = findInput(host, '名称');
    expect(inputAfterFailure).toBeDefined();
    expect(inputAfterFailure?.value).toBe('SlowNet QA User');
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });
});
