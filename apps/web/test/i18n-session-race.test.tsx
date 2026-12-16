import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDom } from './mini-dom.js';

const apiGetMock = vi.fn();
const apiPatchMock = vi.fn();

vi.mock('../src/api/client.js', () => ({
  api: {
    get: (...args: unknown[]) => apiGetMock(...args),
    patch: (...args: unknown[]) => apiPatchMock(...args),
  },
}));

vi.mock('../src/board/desktop-locale.js', () => ({
  useDesktopLocaleSync: () => {},
}));

import { I18nProvider, useI18n } from '../src/i18n/provider.js';

let setLocaleRef: ((next: 'zh' | 'en') => void) | null = null;
let latestLocale: string | null = null;

function LocaleProbe() {
  const { locale, setLocale } = useI18n();
  setLocaleRef = setLocale;
  latestLocale = locale;
  return h('span', { 'data-testid': 'locale' }, locale);
}

describe('I18nProvider session sync race', () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
      root = null;
    }
    setLocaleRef = null;
    latestLocale = null;
    vi.clearAllMocks();
    (globalThis as { window?: { localStorage?: Storage } }).window?.localStorage?.clear();
  });

  it('does not overwrite explicit setLocale choice when an in-flight /api/user/me resolves with stale locale', async () => {
    const { host } = installDom();
    const store = new Map<string, string>([['cairn.locale', 'en']]);
    Object.defineProperty(globalThis.window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
        clear: () => store.clear(),
      },
    });

    let resolveMe!: (value: { id: string; locale: 'en' | 'zh' }) => void;
    apiGetMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMe = resolve;
        }),
    );
    apiPatchMock.mockResolvedValue({});

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host as unknown as Element);

    flushSync(() => {
      root?.render(
        h(QueryClientProvider, { client: qc }, h(I18nProvider, null, h(LocaleProbe))),
      );
    });
    expect(latestLocale).toBe('en');

    await Promise.resolve();
    flushSync(() => {
      setLocaleRef?.('zh');
    });
    expect(latestLocale).toBe('zh');

    resolveMe({ id: 'user-1', locale: 'en' });
    await new Promise((r) => setTimeout(r, 20));

    expect(latestLocale).toBe('zh');
    expect(qc.getQueryData<{ locale?: string }>(['session'])?.locale).toBe('zh');
  });
});
