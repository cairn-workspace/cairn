import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { HomeC } from '../src/board/home-c.js';
import { resetSidePanelStoreForTest, resolveSidePanelVisibility, sidePanelStore } from '../src/board/side-panel-store.js';
import type { ChiefSurface } from '../src/coordinator/use-chief-surface.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, installDom } from './mini-dom.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function mountRoot(node: unknown): Root {
  return createRoot(node as Element);
}

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  resetSidePanelStoreForTest();
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function emptySurface(): ChiefSurface {
  return {
    load: 'ready',
    retry: () => {},
    chiefData: { bound: false, threadTitle: "", stream: [], running: false },
    chiefUnread: 0,
    chiefBusy: false,
    chiefFresh: false,
    onSend: () => {},
    onStop: () => {},
    onAnswerQuestion: () => {},
    onRetryTurn: () => {},
  };
}

describe('HomeC side panel visibility across conversation switch (#5648)', () => {
  it('hides the side panel when switching from a conversation with an open drawer to one with no open pane, and restores it on return', async () => {
    vi.stubGlobal('sessionStorage', createMemoryStorage());
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    resetSidePanelStoreForTest();
    const { host } = installDom();
    Reflect.set(globalThis.document, 'querySelector', () => null);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    let nav: ((to: string) => void) | null = null;
    let currentSearch = '';

    function Harness() {
      const navigate = useNavigate();
      const loc = useLocation();
      nav = (to: string) => navigate(to);
      currentSearch = loc.search;
      const params = new URLSearchParams(loc.search);
      const projectId = params.get('project');
      return h(HomeC, {
        surface: emptySurface(),
        todos: [],
        now: 1_760_000_000_000,
        projectId,
        projectName: projectId ? 'Demo Web App' : null,
        tasks: { entries: [], questions: [] },
      });
    }

    root = mountRoot(host);
    await act(async () => {
      root?.render(
        h(I18nProvider, {
          initialLocale: 'zh',
          children: h(QueryClientProvider, {
            client: qc,
            children: h(LiveDataContext.Provider, {
              value: {
                live: false,
                teamId: undefined,
                userName: 'Owner',
                user: { displayName: 'Owner', avatarUrl: null },
                instanceQuery: undefined,
              },
              children: h(MemoryRouter, {
                initialEntries: ['/app?pane=tasks'],
                children: h(TooltipProvider, {
                  children: h(Suspense, {
                    fallback: null,
                    children: h(Harness),
                  }),
                }),
              }),
            }),
          }),
        }),
      );
      await Promise.resolve();
    });

    const visibleSidePanels = () =>
      descendants(host).filter(
        (node) =>
          node.tagName === 'ASIDE' &&
          (node.getAttribute('class') ?? '').includes('side-panel') &&
          !node.hasAttribute('hidden'),
      );

    expect(visibleSidePanels().length).toBe(1);
    expect(sidePanelStore.isShown()).toBe(true);
    await act(async () => {
      nav?.("/app?project=demo-web-app&chat=1");
    });
    expect(new URLSearchParams(currentSearch).get("pane")).toBe("tasks");
    expect(sidePanelStore.stateOf("project:demo-web-app").selected).toBe("tasks");
    expect(visibleSidePanels()).toHaveLength(1);

    await act(async () => {
      nav?.("/app?project=demo-web-app&chat=1");
    });
    expect(new URLSearchParams(currentSearch).get("pane")).toBeNull();
    expect(sidePanelStore.isShown()).toBe(false);
    expect(visibleSidePanels()).toHaveLength(0);
  });

  it("resolveSidePanelVisibility falls back to tasks when panelShown is true and selected is null", () => {
    expect(
      resolveSidePanelVisibility({
        paneShown: true,
        urlArtifact: null,
        urlPane: null,
        panelShown: true,
        convPanel: { panes: [], selected: null, files: [], file: null, maximized: false, fullscreenOver: null },
      }),
    ).toEqual({ activePane: "tasks", sidePanelVisible: true, pane: "tasks" });
  });
});
