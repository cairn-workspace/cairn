import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { installDom } from './mini-dom.js';

vi.mock('../src/coordinator/use-chief-surface.js', () => ({
  useChiefSurface: () => ({
    chiefData: { stream: [], threadId: 't1', threadTitle: 'Chief' },
  }),
}));

vi.mock('../src/coordinator/desktop-activity.js', () => ({
  useDesktopActivityReport: () => {},
}));

vi.mock('../src/tray/tray-sync.js', () => ({
  useDesktopTraySync: () => {},
}));

vi.mock('../src/lib/route-prefetch-bus.js', () => ({
  scheduleWorkbenchChunkWarmup: () => () => {},
}));

vi.mock('../src/components/accounts/account-dialogs.js', () => ({
  AccountDialogsHost: () => null,
}));

vi.mock('../src/board/artifact/artifact-host.js', () => ({
  ArtifactHost: ({ children }: { children?: unknown }) => children ?? null,
}));

import { ChiefRoot } from '../src/coordinator/chief-root.js';
import { runKeyCommand } from '../src/keymap/keymap.js';
import { useSearchState } from '../src/overlay/search-state.js';

let root: Root | null = null;

function installTestGlobals() {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const dom = installDom();
  const nav = (globalThis as Record<string, unknown>).navigator as Record<string, unknown> | undefined;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { ...(nav ?? {}), language: 'zh-CN', userAgent: 'Mozilla/5.0' },
  });
  Object.defineProperty(globalThis.window, 'history', { configurable: true, value: { state: { idx: 0 } } });
  Object.defineProperty(globalThis.window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  const docEl = globalThis.document.documentElement;
  if (!docEl.classList) {
    Object.defineProperty(docEl, 'classList', {
      configurable: true,
      value: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
    });
  }
  return dom;
}

afterEach(async () => {
  if (root !== null) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
});

describe('useSearchState stays mutually exclusive with ChiefRoot settings overlay', () => {
  it('closes SearchPanel when Mod+, opens settings and blocks Mod+K while settings is open', async () => {
    const { host } = installTestGlobals();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let searchOpen = false;
    let settingsRendered = false;

    function BoardProbe() {
      const search = useSearchState(false, '');
      searchOpen = search.open;
      return h('div', { 'data-search-open': String(search.open) });
    }

    function FakeSettingsDialog({ open }: { open?: boolean; section: string; onClose: () => void }) {
      settingsRendered = open !== false;
      return h('div', { 'data-settings-open': String(settingsRendered) });
    }

    root = createRoot(host as never);
    await act(async () => {
      root?.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            LiveDataContext.Provider,
            { value: { live: false, teamId: 'team_1', ready: true, mode: 'demo' } as never },
            h(
              I18nProvider,
              null,
              h(
                MemoryRouter,
                { initialEntries: ['/app'] },
                h(ChiefRoot, {
                  routes: [{ path: '/app', element: h(BoardProbe) }],
                  dialogRoutes: [],
                  SettingsDialog: FakeSettingsDialog,
                }),
              ),
            ),
          ),
        ),
      );
    });

    expect(searchOpen).toBe(false);
    expect(settingsRendered).toBe(false);

    await act(async () => {
      runKeyCommand('search.toggle');
    });
    expect(searchOpen).toBe(true);

    await act(async () => {
      runKeyCommand('settings.open');
    });
    expect(settingsRendered).toBe(true);
    expect(searchOpen).toBe(false);

    await act(async () => {
      runKeyCommand('search.toggle');
    });
    expect(searchOpen).toBe(false);
  });
});
