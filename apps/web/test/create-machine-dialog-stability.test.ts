import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TailnetDiscovery, TailscaleAccess } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

let mockAccess: TailscaleAccess | undefined;
let mockDiscovery: TailnetDiscovery | undefined;
let mockDiscoveryLoading = false;

vi.mock('@base-ui/react/dialog', () => {
  const passThrough =
    (tag: string) =>
    ({
      children,
      initialFocus: _initialFocus,
      finalFocus: _finalFocus,
      keepMounted: _keepMounted,
      forceRender: _forceRender,
      render,
      ...rest
    }: {
      children?: ReactNode;
      initialFocus?: unknown;
      finalFocus?: unknown;
      keepMounted?: unknown;
      forceRender?: unknown;
      render?: ReactNode;
      [key: string]: unknown;
    }) => {
      if (render !== undefined) {
        return createElement(tag, rest, render, children);
      }
      return createElement(tag, rest, children);
    };

  const Dialog = {
    Root: ({ children, open = true }: { children?: ReactNode; open?: boolean }) =>
      open ? createElement('div', { 'data-mock-dialog-root': 'true' }, children) : null,
    Trigger: passThrough('button'),
    Portal: ({ children }: { children?: ReactNode }) => children ?? null,
    Backdrop: passThrough('div'),
    Popup: passThrough('div'),
    Title: passThrough('h2'),
    Description: passThrough('p'),
    Close: ({
      render,
      children,
      ...rest
    }: {
      render?: React.ReactElement<{ children?: ReactNode; [key: string]: unknown }>;
      children?: ReactNode;
      [key: string]: unknown;
    }) => {
      if (render !== undefined) {
        return createElement(render.type, { ...render.props, ...rest }, children);
      }
      return createElement('button', rest, children);
    },
  };
  return { Dialog };
});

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
      isLoading: mockDiscoveryLoading,
      isError: false,
    }),
    // The host's addresses have loaded and name none, so the Runner commands use the page's own origin.
    useRemoteRoutes: () => ({ data: { routes: [] }, isPending: false }),
  };
});

import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CreateMachineDialog } from '../src/resources/create-machine-dialog.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const APP_CSS_PATH = resolve(TEST_DIR, '../src/styles/app.css');
const CREATE_MACHINE_PATH = resolve(TEST_DIR, '../src/resources/create-machine-dialog.tsx');

function renderLiveDialogHtml(): string {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8787' } });
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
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
              open: true,
              onClose: () => {},
              teamId: 'team_1',
            }),
          }),
        }),
      }),
    }),
  );
}

afterEach(() => {
  mockAccess = undefined;
  mockDiscovery = undefined;
  mockDiscoveryLoading = false;
  vi.unstubAllGlobals();
});

describe('CreateMachineDialog & dialog-content stability', () => {
  it('does not transition translate or transform on [data-slot="dialog-content"]', () => {
    const css = readFileSync(APP_CSS_PATH, 'utf8');
    const rule = css.match(/\[data-slot="dialog-content"\](?=,|\s*\{)[^{]*\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('transition-property');
    expect(rule).not.toMatch(/\btranslate\b/);
    expect(rule).not.toMatch(/\btransform\b/);
  });

  it('uses a single DialogShell in CreateMachineDialog, which every tab, Tailnet included, draws into', () => {
    const src = readFileSync(CREATE_MACHINE_PATH, 'utf8');
    const shellMatches = src.match(/<DialogShell\b/g) ?? [];
    expect(shellMatches).toHaveLength(1);
  });

  it('renders wizard loading state with stable body min-height while access is pending', () => {
    mockAccess = undefined;
    mockDiscovery = undefined;
    mockDiscoveryLoading = false;

    const html = renderLiveDialogHtml();
    expect(html).toContain('data-testid="tailnet-peer-loading"');
    expect(html).toContain('min-h-[min(424px,calc(100dvh-220px))]');
    expect(html).not.toContain('Checking Tailscale');
  });

  it('preserves stable body min-height when access resolves to not-installed', () => {
    mockAccess = { state: 'not-installed', url: null, consentUrl: null };
    mockDiscovery = undefined;

    const html = renderLiveDialogHtml();
    expect(html).toContain('data-testid="add-machine-mode-tabs"');
    expect(html).toContain('min-h-[min(424px,calc(100dvh-220px))]');
  });
});
