import { type ReactNode, Suspense, useSyncExternalStore } from 'react';
import {
  createBrowserRouter,
  matchRoutes,
  Navigate,
  type RouteObject,
  useLocation,
} from 'react-router';
// The react-dom provider honours a navigation's `flushSync`, which a URL that pairs with a store change needs.
import { RouterProvider } from 'react-router/dom';
import { ApiProvider, LiveDataBridge } from './api/provider.js';
import { useSidePanelOpen } from './board/app-sidebar.js';
import { useNarrow, usePanelDocked } from './board/use-narrow.js';
import { ChiefRoot } from './chief/chief-root.js';
import { DelayedRouteFrame } from './components/loading-frames.js';
import { retryableLazy, SubtreeErrorBoundary } from './components/subtree-error-boundary.js';
import { Toaster } from './components/ui/toaster.js';
import { TooltipProvider } from './components/ui/tooltip.js';
import { I18nProvider } from './i18n/provider.js';
import {
  prefetchNewProjectRoute,
  prefetchProjectChannel,
  prefetchProjectSettingsRoute,
  prefetchSettingsShell,
  scheduleIdlePrefetch,
  scheduleWorkbenchChunkWarmup,
} from './lib/route-prefetch.js';
import { registerRoutePrefetchHandlers } from './lib/route-prefetch-bus.js';
import { ImPairingRequestBanner } from './overlay/im-pairing-request-banner.js';
import { TokenGate } from './overlay/token-gate.js';
import { ProjectHomeRedirect } from './pages/project-redirect.js';
import { PwaBridge } from './pwa/register.js';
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
import { MachineDetailRedirect } from './resources/machine-detail-page.js';
import { BoardPage } from './routes/board-page.js';
import { RunRedirect } from './runs/run-redirect.js';
import { SETTINGS_HREF, settingsSectionOf } from './settings/settings-href.js';
import { LegacyModelRoutingRedirect, SettingsRedirect } from './settings/settings-redirect.js';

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

registerRoutePrefetchHandlers({
  prefetchSettingsShell,
  prefetchNewProjectRoute,
  prefetchProjectChannel,
  prefetchProjectSettingsRoute,
  scheduleWorkbenchChunkWarmup,
});

const SettingsDialog = retryableLazy(() =>
  import('./settings/settings-page.js').then((m) => ({ default: m.SettingsDialog })),
);

export const router = createBrowserRouter([
  {
    HydrateFallback: DelayedRouteFrame,
    element: (
      <RouteBoundary>
        <LiveDataBridge onLiveReady={scheduleIdlePrefetch} />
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
        element: (
          <>
            <PwaBridge />
            <ImPairingRequestBanner />
          </>
        ),
        children: [
          {
            element: (
              <ChiefRoot
                routes={PAGE_ROUTES}
                dialogRoutes={DIALOG_ROUTES}
                SettingsDialog={SettingsDialog}
              />
            ),
            children: [{ path: '*', element: null }],
          },
        ],
      },
    ],
  },
]);

const PANEL_TOAST_INSET = 16;
const COMPOSER_CLEARANCE = 112;

function PanelAwareToaster() {
  const location = useSyncExternalStore(router.subscribe, () => router.state.location);
  const docked = usePanelDocked();
  const narrow = useNarrow();
  const panelOpen = useSidePanelOpen(location.pathname, location.search);
  if (narrow) return <Toaster />;
  const dialogOpen =
    matchRoutes(DIALOG_ROUTES, location) !== null || settingsSectionOf(location.pathname) !== null;
  const panelOnly = docked && panelOpen;
  return (
    <Toaster
      position="bottom-right"
      offset={{
        right: PANEL_TOAST_INSET,
        bottom: panelOnly || dialogOpen ? PANEL_TOAST_INSET : COMPOSER_CLEARANCE,
      }}
    />
  );
}

export function App() {
  return (
    <ApiProvider>
      <I18nProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
          <TokenGate />
        </TooltipProvider>
        <PanelAwareToaster />
      </I18nProvider>
    </ApiProvider>
  );
}
