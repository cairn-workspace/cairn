import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EmbeddedShell } from '../src/pages/embedded-shell.js';
import { installDom } from './mini-dom.js';

const createProviderDialogProps = vi.fn();

vi.mock('../src/resources/create-provider-dialog.js', () => ({
  CreateProviderDialog: (props: { open: boolean }) => {
    createProviderDialogProps(props);
    return null;
  },
}));

vi.mock('../src/resources/connect-apps/composio-snapshot.js', () => ({
  useComposioSnapshot: () => ({
    toolkits: [],
    error: null,
    retry: vi.fn(),
  }),
}));

vi.mock('../src/components/accounts/use-account-hosts.js', () => ({
  useAccountHosts: () => ({
    hosts: [],
    query: { isPending: false, isError: false, error: null },
  }),
}));

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  const idleMutation = { isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() };
  return {
    ...actual,
    useCapabilities: () => ({ data: { githubOAuth: true }, isPending: false }),
    useModelSources: () => ({ data: { sources: [] }, isPending: false, isError: false, error: null }),
    useProviders: () => ({
      data: { providers: [] },
      isPending: false,
      isFetching: false,
      isError: false,
      error: null,
    }),
    useModelRouting: () => ({ data: undefined, isPending: false, isError: false, error: null }),
    useSaveProviderOrder: () => idleMutation,
    useMcpServers: () => ({ data: [], isPending: false, isError: false, error: null }),
    useMcpConnectors: () => ({ data: [], isPending: false, isError: false, error: null }),
    useLocalMcp: () => ({ data: [], isPending: false, isError: false, error: null }),
    useComposioApps: () => ({ data: { configured: false }, isPending: false, isError: false, error: null }),
    useMachines: () => ({ data: [], isPending: false, isError: false, error: null }),
    useGithubConnector: () => ({ data: undefined, isPending: false, isError: false, error: null }),
    useApiMutations: () => ({
      createProvider: idleMutation,
      patchProvider: idleMutation,
      deleteProvider: idleMutation,
      testProvider: idleMutation,
      probeProviderModels: idleMutation,
      startProviderOAuth: idleMutation,
      startCodexDevice: idleMutation,
      pollCodexDevice: idleMutation,
      startXaiDevice: idleMutation,
      pollXaiDevice: idleMutation,
      createMcpConnector: idleMutation,
      patchMcpConnector: idleMutation,
      checkMcpConnector: idleMutation,
      deleteMcpConnector: idleMutation,
      startMcpOAuth: idleMutation,
      startMcpOAuthRelay: idleMutation,
      cancelMcpOAuthRelay: idleMutation,
      completeMcpOAuthRelay: idleMutation,
      saveComposioKey: idleMutation,
      deleteComposioKey: idleMutation,
      connectComposioApp: idleMutation,
      completeComposioApp: idleMutation,
      importLocalMcp: idleMutation,
    }),
  };
});

import { AddProviderFlow } from '../src/resources/add-provider-flow.js';
import { McpServersPage } from '../src/resources/mcp-servers-page.js';
import { ProvidersSection } from '../src/resources/providers-page.js';

let root: Root | null = null;

function installTestGlobals() {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const dom = installDom();
  const nav = (globalThis as Record<string, unknown>).navigator as Record<string, unknown> | undefined;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { ...(nav ?? {}), language: "zh-CN", userAgent: "Mozilla/5.0" },
  });
  const docEl: object = globalThis.document.documentElement;
  if (!('classList' in docEl) || !globalThis.document.documentElement.classList) {
    Object.defineProperty(docEl, 'classList', {
      configurable: true,
      value: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
    });
  }
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    },
  });
  return dom;
}

afterEach(async () => {
  if (root !== null) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  createProviderDialogProps.mockClear();
});

async function mountWithRouter(initialEntry: string, active: boolean, child: ReactNode) {
  const { host } = installTestGlobals();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let currentSearch = '';

  function LocationProbe() {
    currentSearch = useLocation().search;
    return null;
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
              { initialEntries: [initialEntry] },
              h(LocationProbe),
              h(EmbeddedShell.Provider, { value: { titleMetaSlot: null, active } }, child),
            ),
          ),
        ),
      ),
    );
  });

  return {
    getSearch: () => currentSearch,
    host,
  };
}

describe('settings OAuth searchParams and AddProviderFlow respect useEmbeddedShellActive', () => {
  it('inactive ProvidersSection does not strip ?oauth=error or mount AddProviderFlow', async () => {
    const { getSearch } = await mountWithRouter(
      '/settings/mcp-servers?oauth=error&reason=access_denied',
      false,
      h(ProvidersSection),
    );
    expect(getSearch()).toBe('?oauth=error&reason=access_denied');
    expect(createProviderDialogProps).not.toHaveBeenCalled();
  });

  it('active ProvidersSection still consumes ?oauth=error and opens CreateProviderDialog', async () => {
    const { getSearch } = await mountWithRouter(
      '/settings/providers?oauth=error&reason=access_denied',
      true,
      h(ProvidersSection),
    );
    expect(getSearch()).toBe('');
    expect(createProviderDialogProps).toHaveBeenCalledWith(
      expect.objectContaining({ open: true }),
    );
  });

  it('inactive McpServersPage does not strip ?oauth=connected&provider=openai', async () => {
    const { getSearch } = await mountWithRouter(
      '/settings/providers?oauth=connected&provider=openai',
      false,
      h(McpServersPage),
    );
    expect(getSearch()).toBe('?oauth=connected&provider=openai');
  });

  it('active McpServersPage still consumes ?oauth=error&reason=access_denied', async () => {
    const { getSearch } = await mountWithRouter(
      '/settings/mcp-servers?oauth=error&reason=access_denied',
      true,
      h(McpServersPage),
    );
    expect(getSearch()).toBe('');
  });

  it('AddProviderFlow keeps CreateProviderDialog closed when EmbeddedShell is inactive', async () => {
    await mountWithRouter(
      '/settings/mcp-servers',
      false,
      h(AddProviderFlow, {
        teamId: 'team_1',
        live: false,
        view: 'picker',
        onViewChange: vi.fn(),
        connectError: null,
        onConnectError: vi.fn(),
      }),
    );
    expect(createProviderDialogProps).toHaveBeenCalledWith(
      expect.objectContaining({ open: false }),
    );
  });

  it('AddProviderFlow opens CreateProviderDialog when EmbeddedShell is active', async () => {
    await mountWithRouter(
      '/settings/providers',
      true,
      h(AddProviderFlow, {
        teamId: 'team_1',
        live: false,
        view: 'picker',
        onViewChange: vi.fn(),
        connectError: null,
        onConnectError: vi.fn(),
      }),
    );
    expect(createProviderDialogProps).toHaveBeenCalledWith(
      expect.objectContaining({ open: true }),
    );
  });
});
