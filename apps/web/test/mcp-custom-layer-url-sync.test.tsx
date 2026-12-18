import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  EmbeddedShell,
  type EmbeddedShellValue,
  type SettingsBreadcrumbTail,
} from '../src/pages/embedded-shell.js';
import { McpServersPage } from '../src/resources/mcp-servers-page.js';
import { descendants, installDom, TestEvent } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: 'team-1' }),
}));

vi.mock('../src/resources/connect-apps/composio-snapshot.js', () => ({
  useComposioSnapshot: () => ({ toolkits: [], error: null, retry: vi.fn() }),
}));

let root: Root | null = null;

afterEach(() => {
  if (root !== null) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
});

function mountMcpPage(initialEntry: string) {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const setBreadcrumbTail = vi.fn<(tail: SettingsBreadcrumbTail | null) => void>();
  let currentSearch = '';
  let navigateFn: ((to: string) => void) | null = null;

  function LocationProbe() {
    const loc = useLocation();
    const nav = useNavigate();
    currentSearch = loc.search;
    navigateFn = (to: string) => nav(to);
    return null;
  }

  function renderWithShell(shell: EmbeddedShellValue) {
    act(() => {
      root?.render(
        h(
          QueryClientProvider,
          { client: qc },
          h(
            MemoryRouter,
            { initialEntries: [initialEntry] },
            h(I18nProvider, {
              initialLocale: 'zh',
              children: h(
                EmbeddedShell.Provider,
                { value: shell },
                h(LocationProbe),
                h(McpServersPage),
              ),
            }),
          ),
        ),
      );
    });
  }

  const container: unknown = host;
  if (!(container instanceof Element)) {
    throw new Error('Expected test host to be an Element');
  }
  root = createRoot(container);
  renderWithShell({ titleMetaSlot: null, setBreadcrumbTail, active: true });

  const findByTestId = (testId: string) =>
    descendants(host).find((el) => el.getAttribute('data-testid') === testId) ?? null;

  return {
    setBreadcrumbTail,
    findByTestId,
    getSearch: () => currentSearch,
    clickTestId: (testId: string) => {
      const node = findByTestId(testId);
      expect(node).not.toBeNull();
      act(() => {
        node?.dispatchEvent(new TestEvent('click'));
      });
    },
    navigate: (to: string) => {
      act(() => {
        navigateFn?.(to);
      });
    },
    renderWithShell,
  };
}

describe('McpServersPage custom-mcp URL and breadcrumb sync (#5580)', () => {
  it('restores custom-mcp layer and breadcrumb tail directly from ?tab=custom-mcp', () => {
    const view = mountMcpPage('/app/settings/mcp?tab=custom-mcp');
    expect(view.findByTestId('connect-apps-custom-mcp-view')).not.toBeNull();
    expect(view.findByTestId('connect-apps-view')).toBeNull();
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: '自定义 MCP' }),
    );
  });

  it('syncs ?tab=custom-mcp and breadcrumb tail on open, and returns to root on sidebar/breadcrumb navigation', () => {
    const view = mountMcpPage('/app/settings/mcp');
    expect(view.findByTestId('connect-apps-view')).not.toBeNull();
    expect(view.getSearch()).toBe('');

    view.clickTestId('connect-apps-view-plugins');

    expect(view.getSearch()).toBe('?tab=custom-mcp');
    expect(view.findByTestId('connect-apps-custom-mcp-view')).not.toBeNull();
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: '自定义 MCP' }),
    );

    view.navigate('/app/settings/mcp');
    expect(view.getSearch()).toBe('');
    expect(view.findByTestId('connect-apps-view')).not.toBeNull();
    expect(view.findByTestId('connect-apps-custom-mcp-view')).toBeNull();
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(null);
  });

  it('clears ?tab=custom-mcp via breadcrumb tail onBack handler', () => {
    const view = mountMcpPage('/app/settings/mcp?tab=custom-mcp');
    const lastTail = view.setBreadcrumbTail.mock.calls.at(-1)?.[0];
    expect(lastTail?.label).toBe('自定义 MCP');
    expect(typeof lastTail?.onBack).toBe('function');

    act(() => {
      lastTail?.onBack?.();
    });

    expect(view.getSearch()).toBe('');
    expect(view.findByTestId('connect-apps-view')).not.toBeNull();
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(null);
  });

  it('clears breadcrumb tail when hidden in SettingsPage and restores it when reactivated', () => {
    const view = mountMcpPage('/app/settings/mcp?tab=custom-mcp');
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: '自定义 MCP' }),
    );

    view.renderWithShell({ titleMetaSlot: null, active: false });
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(null);

    view.renderWithShell({
      titleMetaSlot: null,
      setBreadcrumbTail: view.setBreadcrumbTail,
      active: true,
    });
    expect(view.setBreadcrumbTail).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: '自定义 MCP' }),
    );
  });
});
