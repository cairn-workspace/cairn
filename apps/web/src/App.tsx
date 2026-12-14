import { type ReactNode, Suspense, useEffect, useState } from 'react';
import { createBrowserRouter, Navigate, type RouteObject, useLocation } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { ApiProvider, LiveDataBridge } from './api/provider.js';
import { DelayedRouteFrame } from './components/loading-frames.js';
import { retryableLazy, SubtreeErrorBoundary } from './components/subtree-error-boundary.js';
import { TooltipProvider } from './components/ui/tooltip.js';
import { I18nProvider } from './i18n/provider.js';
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
const PwaBridge = retryableLazy(
  () => import('./pwa/register.js').then((m) => ({ default: m.PwaBridge })),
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
  { path: '/app/schedules', element: <ProjectHomeRedirect pane="tasks" tab="scheduled" /> },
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

function DeferredOverlays() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), 120);
    return () => window.clearTimeout(timer);
  }, []);
  if (!ready) return null;
  return (
    <Suspense fallback={null}>
      <PwaBridge />
      <ImPairingRequestBanner />
    </Suspense>
  );
}

export const router = createBrowserRouter([
  {
    HydrateFallback: DelayedRouteFrame,
    element: (
      <RouteBoundary>
        <LiveDataBridge
          onLiveReady={(qc, teamId) => {
            let cancel: (() => void) | undefined;
            const timer = window.setTimeout(() => {
              void import('./lib/route-prefetch.js').then((m) => {
                cancel = m.scheduleIdlePrefetch(qc, teamId);
              });
            }, 300);
            return () => {
              window.clearTimeout(timer);
              cancel?.();
            };
          }}
        />
      </RouteBoundary>
    ),
    children: [
      {
        path: '/tray',
        element: (
          <Suspense fallback={<DelayedRouteFrame />}>
            <TrayPage />
          </Suspense>
        ),
      },
      {
        element: <DeferredOverlays />,
        children: [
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
    ],
  },
]);

export function App() {
  const [chromeReady, setChromeReady] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setChromeReady(true);
      void Promise.all([
        import('./lib/route-prefetch.js'),
        import('./lib/route-prefetch-bus.js'),
      ]).then(([prefetch, bus]) => {
        bus.registerRoutePrefetchHandlers({
          prefetchSettingsShell: prefetch.prefetchSettingsShell,
          prefetchNewProjectRoute: prefetch.prefetchNewProjectRoute,
          prefetchProjectChannel: prefetch.prefetchProjectChannel,
          prefetchProjectSettingsRoute: prefetch.prefetchProjectSettingsRoute,
          scheduleWorkbenchChunkWarmup: prefetch.scheduleWorkbenchChunkWarmup,
        });
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <ApiProvider>
      <I18nProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
          {chromeReady ? (
            <Suspense fallback={null}>
              <TokenGate />
            </Suspense>
          ) : null}
        </TooltipProvider>
        {chromeReady ? (
          <Suspense fallback={null}>
            <PanelAwareToaster router={router} dialogRoutes={DIALOG_ROUTES} />
          </Suspense>
        ) : null}
      </I18nProvider>
    </ApiProvider>
  );
}
