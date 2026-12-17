import type { QueryClient } from '@tanstack/react-query';
import { type ReactNode, StrictMode, Suspense, startTransition, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, type RouteObject, useLocation } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { ApiProvider, LiveDataBridge } from './api/provider.js';
import { DelayedRouteFrame, TrayRouteFrame } from './components/route-frame.js';
import { retryableLazy, SubtreeErrorBoundary } from './components/subtree-error-boundary.js';
import { I18nProvider } from './i18n/provider.js';
import {
  registerRoutePrefetchHandlers,
  resetRoutePrefetchHandlers,
} from './lib/route-prefetch-bus.js';
import {
  MACHINES_HREF,
  MCP_HREF,
  MODEL_ROUTING_HREF,
  PROVIDERS_HREF,
  ROUTING_SETTINGS_HREF,
  RUN_PATH,
  SECRETS_HREF,
  SKILLS_HREF,
  USAGE_PATH,
} from './resources/hrefs.js';
import { SETTINGS_HREF } from './settings/settings-href.js';

const ChiefRoot = retryableLazy(() =>
  import('./chief/chief-root.js').then((m) => ({ default: m.ChiefRoot })),
);
const PanelAwareToaster = retryableLazy(
  () =>
    import('./components/panel-aware-toaster.js').then((m) => ({
      default: m.PanelAwareToaster,
    })),
  { warmup: false },
);
const BoardPage = retryableLazy(() =>
  import('./routes/board-page.js').then((m) => ({ default: m.BoardPage })),
);
const ProjectHomeRedirect = retryableLazy(() =>
  import('./pages/project-redirect.js').then((m) => ({ default: m.ProjectHomeRedirect })),
);
const MachineDetailRedirect = retryableLazy(
  () =>
    import('./resources/machine-detail-page.js').then((m) => ({
      default: m.MachineDetailRedirect,
    })),
  { warmup: false },
);
const RunRedirect = retryableLazy(
  () => import('./runs/run-redirect.js').then((m) => ({ default: m.RunRedirect })),
  { warmup: false },
);
const SettingsRedirect = retryableLazy(
  () => import('./settings/settings-redirect.js').then((m) => ({ default: m.SettingsRedirect })),
  { warmup: false },
);
const LegacyModelRoutingRedirect = retryableLazy(
  () =>
    import('./settings/settings-redirect.js').then((m) => ({
      default: m.LegacyModelRoutingRedirect,
    })),
  { warmup: false },
);
const ImPairingRequestBanner = retryableLazy(
  () =>
    import('./overlay/im-pairing-request-banner.js').then((m) => ({
      default: m.ImPairingRequestBanner,
    })),
  { warmup: false },
);
const TokenGate = retryableLazy(
  () => import('./overlay/token-gate.js').then((m) => ({ default: m.TokenGate })),
  { warmup: false },
);

function RouteBoundary({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  return <SubtreeErrorBoundary resetKey={`${pathname}${search}`}>{children}</SubtreeErrorBoundary>;
}

function withBoundary(routes: RouteObject[]): RouteObject[] {
  return routes.map((route) => ({
    ...route,
    element: route.element === null ? null : <RouteBoundary>{route.element}</RouteBoundary>,
  }));
}

const UsagePage = retryableLazy(() =>
  import('./routes/usage-page.js').then((m) => ({ default: m.UsagePage })),
);
const ProjectNewPage = retryableLazy(() =>
  import('./pages/project-new-page.js').then((m) => ({ default: m.ProjectNewPage })),
);
const ProjectSettingsPage = retryableLazy(() =>
  import('./pages/project-settings-page.js').then((m) => ({ default: m.ProjectSettingsPage })),
);
const MachineAuthorizePage = retryableLazy(
  () =>
    import('./routes/machine-authorize-page.js').then((m) => ({
      default: m.MachineAuthorizePage,
    })),
  { warmup: false },
);
const OarWorkerStreamPage = retryableLazy(
  () => import('./oar/worker-stream-page.js').then((m) => ({ default: m.OarWorkerStreamPage })),
  { warmup: false },
);
const OarCoordinatorStreamPage = retryableLazy(
  () =>
    import('./oar/coordinator-stream-page.js').then((m) => ({
      default: m.CoordinatorStreamPage,
    })),
  { warmup: false },
);
const OarSessionsPage = retryableLazy(
  () => import('./oar/sessions-list-panel.js').then((m) => ({ default: m.OarSessionsPage })),
  { warmup: false },
);
const TrayPage = retryableLazy(
  () => import('./tray/tray-page.js').then((m) => ({ default: m.TrayPage })),
  { warmup: false },
);

const DIALOG_ROUTES = withBoundary([
  { path: USAGE_PATH, element: <UsagePage /> },
  { path: RUN_PATH, element: <RunRedirect /> },
  { path: '/app/project/new', element: <ProjectNewPage /> },
  { path: '/app/project/:id/settings', element: <ProjectSettingsPage /> },
]);

const PAGE_ROUTES = withBoundary([
  { path: '/app', element: <BoardPage /> },
  { path: '/app/schedules', element: <ProjectHomeRedirect pane="memory" tab="scheduled" /> },
  { path: '/app/project/:id', element: <ProjectHomeRedirect /> },
  { path: '/app/project/:id/tasks', element: <ProjectHomeRedirect pane="tasks" /> },
  { path: '/app/team', element: <SettingsRedirect section="routing" /> },
  { path: `${SETTINGS_HREF}/team`, element: <SettingsRedirect section="routing" /> },
  { path: '/app/account', element: <SettingsRedirect section="account" /> },
  { path: SKILLS_HREF, element: <SettingsRedirect section="skills" /> },
  { path: MCP_HREF, element: <SettingsRedirect section="mcp" /> },
  { path: SECRETS_HREF, element: <SettingsRedirect section="secrets" /> },
  { path: MACHINES_HREF, element: <SettingsRedirect section="machines" /> },
  { path: `${MACHINES_HREF}/:id`, element: <MachineDetailRedirect /> },
  { path: '/app/machines/authorize', element: <MachineAuthorizePage /> },
  { path: '/oar/sessions', element: <OarSessionsPage /> },
  { path: '/oar/sessions/:sessionId', element: <OarWorkerStreamPage /> },
  { path: '/oar/coordinator/:threadId', element: <OarCoordinatorStreamPage /> },
  { path: PROVIDERS_HREF, element: <SettingsRedirect section="routing" /> },
  { path: MODEL_ROUTING_HREF, element: <LegacyModelRoutingRedirect /> },
  { path: ROUTING_SETTINGS_HREF, element: <SettingsRedirect section="routing" /> },
  { path: `${SETTINGS_HREF}/:section?`, element: null },
  { path: '*', element: <Navigate to="/app" replace /> },
]);

const SettingsDialog = retryableLazy(() =>
  import('./settings/settings-page.js').then((m) => ({ default: m.SettingsDialog })),
);

const IDLE_PREFETCH_DELAY_MS = 1_800;

let routePrefetchPromise: Promise<typeof import('./lib/route-prefetch.js')> | null = null;

function loadRoutePrefetch(): Promise<typeof import('./lib/route-prefetch.js')> {
  if (routePrefetchPromise === null) {
    routePrefetchPromise = import('./lib/route-prefetch.js').catch((error: unknown) => {
      routePrefetchPromise = null;
      throw error;
    });
  }
  return routePrefetchPromise;
}

function logRoutePreloadFailure(error: unknown): void {
  console.debug('cairn: route preload failed', error);
}

if (typeof window !== 'undefined') {
  const path = window.location.pathname;
  if (path === '/' || path === '/app' || path === '/app/' || path.startsWith('/app/todo')) {
    void ChiefRoot.preload().catch(logRoutePreloadFailure);
    void BoardPage.preload().catch(logRoutePreloadFailure);
  } else if (path.startsWith(SETTINGS_HREF)) {
    void ChiefRoot.preload().catch(logRoutePreloadFailure);
    void SettingsDialog.preload().catch(logRoutePreloadFailure);
    if (path.startsWith(`${SETTINGS_HREF}/machines`)) {
      void import('./resources/machines-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/mcp`)) {
      void import('./resources/mcp-servers-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/routing`)) {
      void import('./resources/model-routing-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/secrets`)) {
      void import('./resources/secrets-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/skills`)) {
      void import('./resources/skills-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/account`)) {
      void import('./routes/account-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/im`)) {
      void import('./routes/im-page.js');
    } else if (path.startsWith(`${SETTINGS_HREF}/remote`)) {
      void import('./routes/remote-access-page.js');
    }
  }
}

function handleLiveReady(qc: QueryClient, teamId: string): () => void {
  let disposed = false;
  let cancel: (() => void) | undefined;
  const timer = window.setTimeout(() => {
    void loadRoutePrefetch()
      .then((m) => {
        if (disposed) return;
        cancel = m.scheduleIdlePrefetch(qc, teamId);
      })
      .catch(logRoutePreloadFailure);
  }, IDLE_PREFETCH_DELAY_MS);
  return () => {
    disposed = true;
    window.clearTimeout(timer);
    cancel?.();
  };
}

export const router = createBrowserRouter([
  {
    HydrateFallback: DelayedRouteFrame,
    element: (
      <RouteBoundary>
        <LiveDataBridge onLiveReady={handleLiveReady} />
      </RouteBoundary>
    ),
    children: [
      {
        path: '/tray',
        HydrateFallback: TrayRouteFrame,
        element: (
          <Suspense fallback={<TrayRouteFrame />}>
            <TrayPage />
          </Suspense>
        ),
      },
      {
        element: (
          <Suspense fallback={<DelayedRouteFrame />}>
            <ChiefRoot
              routes={PAGE_ROUTES}
              dialogRoutes={DIALOG_ROUTES}
              SettingsDialog={SettingsDialog}
            />
          </Suspense>
        ),
        children: [{ path: '*', element: null }],
      },
    ],
  },
]);

export function RoutePrefetchBridge() {
  useEffect(() => {
    let disposed = false;
    const activeCleanups = new Set<() => void>();
    registerRoutePrefetchHandlers({
      prefetchSettingsShell: (qc, teamId) => {
        if (disposed) return;
        void SettingsDialog.preload().catch(logRoutePreloadFailure);
        void loadRoutePrefetch()
          .then((m) => {
            if (disposed) return;
            m.prefetchSettingsShell(qc, teamId);
          })
          .catch(logRoutePreloadFailure);
      },
      prefetchNewProjectRoute: () => {
        if (disposed) return;
        void ProjectNewPage.preload().catch(logRoutePreloadFailure);
        void loadRoutePrefetch()
          .then((m) => {
            if (disposed) return;
            m.prefetchNewProjectRoute();
          })
          .catch(logRoutePreloadFailure);
      },
      prefetchProjectChannel: (qc, teamId, projectId) => {
        if (disposed) return;
        void loadRoutePrefetch()
          .then((m) => {
            if (disposed) return;
            m.prefetchProjectChannel(qc, teamId, projectId);
          })
          .catch(logRoutePreloadFailure);
      },
      prefetchProjectSettingsRoute: (qc, teamId) => {
        if (disposed) return;
        void ProjectSettingsPage.preload().catch(logRoutePreloadFailure);
        void loadRoutePrefetch()
          .then((m) => {
            if (disposed) return;
            m.prefetchProjectSettingsRoute(qc, teamId);
          })
          .catch(logRoutePreloadFailure);
      },
      prefetchRunTraceRoute: () => {
        if (disposed) return;
        void loadRoutePrefetch()
          .then((m) => {
            if (disposed) return;
            m.prefetchRunTraceRoute();
          })
          .catch(logRoutePreloadFailure);
      },
      scheduleWorkbenchChunkWarmup: () => {
        if (disposed) return () => {};
        let cancelled = false;
        let stop: (() => void) | undefined;
        const cancel = () => {
          if (cancelled) return;
          cancelled = true;
          activeCleanups.delete(cancel);
          window.clearTimeout(warmupTimer);
          stop?.();
        };
        const warmupTimer = window.setTimeout(() => {
          void loadRoutePrefetch()
            .then((m) => {
              if (disposed || cancelled) return;
              stop = m.scheduleWorkbenchChunkWarmup();
            })
            .catch(logRoutePreloadFailure);
        }, IDLE_PREFETCH_DELAY_MS);
        activeCleanups.add(cancel);
        return cancel;
      },
    });
    return () => {
      disposed = true;
      for (const cancel of [...activeCleanups]) {
        cancel();
      }
      activeCleanups.clear();
      resetRoutePrefetchHandlers();
    };
  }, []);
  return null;
}

export function App() {
  const [chromeReady, setChromeReady] = useState(false);
  useEffect(() => {
    let idleId: number | null = null;
    let stopPwa: (() => void) | undefined;
    let disposed = false;
    const mountChrome = () => {
      setChromeReady(true);
      void import('./pwa/register.js').then((m) => {
        if (disposed) return;
        stopPwa = m.startPwaBridge((href) => {
          void router.navigate(href);
        });
      });
    };
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(mountChrome, { timeout: 1000 });
      } else {
        mountChrome();
      }
    }, 1000);
    return () => {
      disposed = true;
      stopPwa?.();
      window.clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, []);
  return (
    <ApiProvider>
      <I18nProvider>
        <RoutePrefetchBridge />
        <RouterProvider router={router} />
        <Suspense fallback={null}>
          <TokenGate />
        </Suspense>
        {chromeReady ? (
          <Suspense fallback={null}>
            <ImPairingRequestBanner />
          </Suspense>
        ) : null}
        {chromeReady ? (
          <Suspense fallback={null}>
            <PanelAwareToaster router={router} dialogRoutes={DIALOG_ROUTES} />
          </Suspense>
        ) : null}
      </I18nProvider>
    </ApiProvider>
  );
}

export function mountApp(container: HTMLElement): void {
  const root = createRoot(container);
  startTransition(() => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
}
