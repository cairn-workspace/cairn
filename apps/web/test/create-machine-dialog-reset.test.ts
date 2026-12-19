import type { TailnetDiscovery, TailscaleAccess } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockAccess: TailscaleAccess | undefined;
let mockDiscovery: TailnetDiscovery | undefined;
let latestMode: string | null = null;
let latestModeChange: ((next: 'desktop' | 'cli') => void) | null = null;
let latestOnManual: (() => void) | null = null;
let latestDialogTitle: string | null = null;

vi.mock('../src/components/ui/button.js', () => ({
  Button: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('button', rest, children),
}));

vi.mock('../src/hooks/use-scroll-region.js', () => ({
  SCROLL_REGION_FOCUS_CLS: '',
  useScrollRegion: () => {},
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BUTTON: 'dialog-btn',
  DialogShell: ({
    title,
    open,
    children,
  }: {
    title: string;
    open?: boolean;
    children?: ReactNode;
  }) => {
    latestDialogTitle = title;
    return open === false ? null : createElement('div', { 'data-mock-shell': 'true' }, children);
  },
}));

vi.mock('../src/components/segmented.js', () => ({
  SegmentedTabs: ({
    value,
    onChange,
  }: {
    value: 'desktop' | 'cli';
    onChange: (next: 'desktop' | 'cli') => void;
  }) => {
    latestMode = value;
    latestModeChange = onChange;
    return createElement('div', { 'data-mock-tabs': value });
  },
}));

vi.mock('../src/resources/tailnet-runner-wizard.js', () => ({
  useTailnetRunnerWizardView: ({ onManual }: { onManual: () => void }) => {
    latestOnManual = onManual;
    return {
      title: 'wizard-title',
      body: createElement('div', { 'data-mock-wizard': 'true' }),
      footer: null,
    };
  },
}));

vi.mock('../src/resources/lan-discovery.js', () => ({
  useLanDiscovery: () => ({ hosts: [] }),
  deduplicateLanHosts: () => [],
}));

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  return {
    ...actual,
    useTailscaleAccess: () => ({
      data: mockAccess,
      isError: false,
      refetch: vi.fn(),
    }),
    useTailnetDiscovery: () => ({
      data: mockDiscovery,
      isLoading: false,
      isError: false,
    }),
    useRemoteRoutes: () => ({ data: { routes: [] }, isPending: false }),
    useEnableTailscaleAccess: () => ({ isPending: false, mutate: vi.fn() }),
    useApproveMachineEnrollment: () => ({ isPending: false, mutate: vi.fn() }),
  };
});

import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CreateMachineDialog } from '../src/resources/create-machine-dialog.js';

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  mockAccess = undefined;
  mockDiscovery = undefined;
  latestMode = null;
  latestModeChange = null;
  latestOnManual = null;
  latestDialogTitle = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderTree(qc: QueryClient, open: boolean) {
  return createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        initialEntries: ['/app/settings/machines'],
        children: createElement(LiveDataContext.Provider, {
          value: {
            live: true,
            teamId: 'team_1',
            userName: 'xmon',
            user: { displayName: 'xmon', avatarUrl: null },
            team: { id: 'team_1', name: 'Alpha' },
          } as never,
          children: createElement(CreateMachineDialog, {
            open,
            onClose: () => {},
            teamId: 'team_1',
          }),
        }),
      }),
    }),
  });
}

describe('CreateMachineDialog resets view state on reopen', () => {
  it('resets manualMode and mode back to wizard and desktop tab after closing and reopening', async () => {
    const dom = installPresenceDom();
    dom.win.location = {
      pathname: '/app/settings/machines',
      href: 'http://127.0.0.1:8787/app/settings/machines',
      origin: 'http://127.0.0.1:8787',
    } as never;
    mockAccess = { state: 'ready', url: 'https://host.ts.net', consentUrl: null };
    mockDiscovery = { state: 'ready', peers: [] } as never;

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(renderTree(qc, true));
    });
    expect(latestDialogTitle).toBe('wizard-title');
    expect(latestMode).toBeNull();

    await act(async () => {
      latestOnManual?.();
    });
    expect(latestDialogTitle).toBe('添加执行机');
    expect(latestMode).toBe('desktop');

    await act(async () => {
      latestModeChange?.('cli');
    });
    expect(latestMode).toBe('cli');

    await act(async () => {
      root.render(renderTree(qc, false));
    });

    latestMode = null;
    await act(async () => {
      root.render(renderTree(qc, true));
    });
    expect(latestDialogTitle).toBe('wizard-title');
    expect(latestMode).toBeNull();

    await act(async () => {
      latestOnManual?.();
    });
    expect(latestMode).toBe('desktop');
  });
});
