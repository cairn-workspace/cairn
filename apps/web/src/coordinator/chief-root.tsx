import { type QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import {
  type ComponentType,
  type ContextType,
  createContext,
  memo,
  type ReactNode,
  Suspense,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  type Location,
  NavigationType,
  type RouteObject,
  UNSAFE_DataRouterContext,
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
  useLocation,
  useNavigate,
  useRoutes,
} from 'react-router';
import { BootstrapGateContext } from '../api/hooks.js';
import { type LiveData, LiveDataContext, useLiveData } from '../api/provider.js';
import { ArtifactHost } from '../board/artifact/artifact-host.js';
import { coordinatorSearch, useOpenComposer } from '../board/open-composer.js';
import {
  MachineIdentityContext,
  type NamedMachine,
} from '../components/machine-identity-context.js';

const RemoteUpdateToasts = retryableLazy(
  () => import('../board/remote-update-toast.js').then((m) => ({ default: m.RemoteUpdateToasts })),
  { warmup: false },
);
const AccountDialogsHost = retryableLazy(
  () =>
    import('../components/accounts/account-dialogs.js').then((m) => ({
      default: m.AccountDialogsHost,
    })),
  { warmup: false },
);

import { resolveScenario } from '@fixtures/scenario.js';
import { DelayedDialogFallback, DelayedRouteFrame } from '../components/loading-frames.js';
import { retryableLazy, SubtreeErrorBoundary } from '../components/subtree-error-boundary.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { TooltipProvider } from '../components/ui/tooltip.js';
import { desktopUpdates } from '../desktop-shell.js';
import type { Locale } from '../i18n/locale.js';
import { I18nProvider, useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { scheduleWorkbenchChunkWarmup } from '../lib/route-prefetch-bus.js';
import { RouteDialogCloseProvider } from '../overlay/route-dialog.js';
import { USAGE_PATH } from '../resources/hrefs.js';
import { defaultSettingsHref, settingsSectionOf } from '../settings/settings-href.js';
import { useSettingsOverlay } from '../settings/use-settings-overlay.js';
import { useDesktopTraySync } from '../tray/tray-sync.js';
import { useDesktopActivityReport } from './desktop-activity.js';
import { type OriginChiefQuestion, originChiefQuestions } from './question-origin.js';
import { type ChiefSurface, useChiefSurface } from './use-chief-surface.js';

export interface ChiefRootApi {
  surface: ChiefSurface;
  pendingQuestions: OriginChiefQuestion[];
}

export interface SettingsDialogProps {
  open?: boolean;
  section: string;
  onClose: () => void;
}

function useOverlayFocusRestore(open: boolean): void {
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  if (!wasOpenRef.current) openerRef.current = document.activeElement as HTMLElement | null;
  useLayoutEffect(() => {
    const justClosed = wasOpenRef.current && !open;
    wasOpenRef.current = open;
    const el = openerRef.current;
    if (justClosed && el instanceof HTMLElement && document.contains(el)) el.focus();
  }, [open]);
}

const ChiefRootContext = createContext<ChiefRootApi | null>(null);

export function useOptionalChiefRoot(): ChiefRootApi | null {
  return useContext(ChiefRootContext);
}

export function useChiefRoot(): ChiefRootApi {
  const api = useContext(ChiefRootContext);
  if (api === null)
    throw new Error('useChiefRoot must be consumed under the ChiefRoot layout route');
  return api;
}

function useCoordinatorKeys(): void {
  const openComposer = useOpenComposer();
  useKeyCommand('coordinator.open', () => openComposer());
  // A task starts from the conversation (the drawer has no add field, bdbb65f0f), so New Task focuses the composer.
  useKeyCommand('task.new', () => openComposer());
}

function useSettingsKey(): void {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  useKeyCommand('settings.open', () => {
    if (settingsSectionOf(pathname) !== null) return;
    navigate({ pathname: defaultSettingsHref(), search: coordinatorSearch(search) });
  });
}

// The desktop app's page keys, which a browser keeps for itself; where the shell has a menu bar, its 重新加载, 后退
// and 前进 run them.
function useDesktopPageKeys(): void {
  const navigate = useNavigate();
  useKeyCommand('page.reload', () => window.location.reload());
  // Back stops at the first page this window opened, so it never leaves the app for the shell's boot page.
  useKeyCommand('history.back', () => {
    if (((window.history.state as { idx?: number } | null)?.idx ?? 0) === 0) return false;
    void navigate(-1);
    return undefined;
  });
  useKeyCommand('history.forward', () => {
    void navigate(1);
  });
}

function routeDialogFallbackMeta(
  pathname: string,
  t: TFunc,
): { title: string; size: 'form' | 'page' } {
  if (pathname === USAGE_PATH) return { title: t('用量'), size: 'page' };
  if (pathname === '/app/project/new') return { title: t('新建项目'), size: 'form' };
  if (pathname.endsWith('/settings')) return { title: t('项目设置'), size: 'page' };
  return { title: t('加载中…'), size: 'page' };
}

const DesktopActivityReporter = memo(function DesktopActivityReporter() {
  useDesktopActivityReport();
  return null;
});

const DesktopTraySyncHost = memo(function DesktopTraySyncHost() {
  useDesktopTraySync();
  return null;
});

const MemoPageRoutes = memo(function MemoPageRoutes({
  routes,
  pageLocation,
  useAmbientLocation,
}: {
  routes: RouteObject[];
  pageLocation: Location;
  useAmbientLocation: boolean;
}) {
  return useRoutes(routes, useAmbientLocation ? undefined : pageLocation);
});

const DataRouterProvider = UNSAFE_DataRouterContext?.Provider;
const NavigationProvider = UNSAFE_NavigationContext?.Provider;
const LocationProvider = UNSAFE_LocationContext?.Provider;
const RouteProvider = UNSAFE_RouteContext?.Provider;

interface BackgroundRootEntry {
  root: Root;
  pendingUnmount: { cancelled: boolean } | null;
}

const bgRoots = new WeakMap<HTMLElement, BackgroundRootEntry>();

const BackgroundPageHost = memo(function BackgroundPageHost({
  routes,
  pageLocation,
  inert,
  useAmbientLocation,
  queryClient,
  locale,
  bootstrapPending,
  liveData,
  machineIdentity,
  chiefRootApi,
  dataRouterCtx,
  navigationCtx,
  pageRouteCtx,
  pageLocationCtx,
}: {
  routes: RouteObject[];
  pageLocation: Location;
  inert: boolean;
  useAmbientLocation: boolean;
  queryClient: QueryClient;
  locale: Locale;
  bootstrapPending: boolean;
  liveData: LiveData;
  machineIdentity: readonly NamedMachine[];
  chiefRootApi: ChiefRootApi;
  dataRouterCtx: ContextType<typeof UNSAFE_DataRouterContext>;
  navigationCtx: ContextType<typeof UNSAFE_NavigationContext>;
  pageRouteCtx: ContextType<typeof UNSAFE_RouteContext>;
  pageLocationCtx: ContextType<typeof UNSAFE_LocationContext>;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const prevPageLocationRef = useRef<Location | null>(null);
  const prevSendingKeysRef = useRef<Set<string>>(new Set());
  const mountedRouteRef = useRef(false);
  const tree = useMemo(() => {
    let routed: ReactNode = (
      <ArtifactHost>
        <Suspense fallback={<DelayedRouteFrame />}>
          <MemoPageRoutes
            routes={routes}
            pageLocation={pageLocation}
            useAmbientLocation={useAmbientLocation}
          />
        </Suspense>
      </ArtifactHost>
    );
    if (LocationProvider != null && pageLocationCtx != null) {
      routed = <LocationProvider value={pageLocationCtx}>{routed}</LocationProvider>;
    }
    if (RouteProvider != null && pageRouteCtx != null) {
      routed = <RouteProvider value={pageRouteCtx}>{routed}</RouteProvider>;
    }
    if (NavigationProvider != null && navigationCtx != null) {
      routed = <NavigationProvider value={navigationCtx}>{routed}</NavigationProvider>;
    }
    if (DataRouterProvider != null && dataRouterCtx != null) {
      routed = <DataRouterProvider value={dataRouterCtx}>{routed}</DataRouterProvider>;
    }
    return (
      <QueryClientProvider client={queryClient}>
        <I18nProvider key={locale} initialLocale={locale}>
          <BootstrapGateContext.Provider value={bootstrapPending}>
            <LiveDataContext.Provider value={liveData}>
              <MachineIdentityContext.Provider value={machineIdentity}>
                <TooltipProvider>
                  <ChiefRootContext.Provider value={chiefRootApi}>
                    {routed}
                  </ChiefRootContext.Provider>
                </TooltipProvider>
              </MachineIdentityContext.Provider>
            </LiveDataContext.Provider>
          </BootstrapGateContext.Provider>
        </I18nProvider>
      </QueryClientProvider>
    );
  }, [
    routes,
    pageLocation,
    useAmbientLocation,
    queryClient,
    locale,
    bootstrapPending,
    liveData,
    machineIdentity,
    chiefRootApi,
    dataRouterCtx,
    navigationCtx,
    pageRouteCtx,
    pageLocationCtx,
  ]);

  useLayoutEffect(() => {
    const hostEl = hostRef.current;
    if (hostEl === null) return;
    let entry = bgRoots.get(hostEl);
    const isInitialMount = entry === undefined;
    if (entry === undefined) {
      entry = { root: createRoot(hostEl), pendingUnmount: null };
      bgRoots.set(hostEl, entry);
    } else if (entry.pendingUnmount !== null) {
      entry.pendingUnmount.cancelled = true;
      entry.pendingUnmount = null;
    }
    const locationChanged =
      prevPageLocationRef.current !== null && prevPageLocationRef.current !== pageLocation;
    const isFirstRealRoute = !mountedRouteRef.current;
    prevPageLocationRef.current = pageLocation;
    const nextSendingKeys = new Set<string>();
    for (const item of chiefRootApi.surface.chiefData.stream ?? []) {
      if (item.kind === 'user' && item.delivery === 'sending' && item.outboxKey !== undefined) {
        nextSendingKeys.add(item.outboxKey);
      }
    }
    let hasNewSending = false;
    for (const key of nextSendingKeys) {
      if (!prevSendingKeysRef.current.has(key)) {
        hasNewSending = true;
        break;
      }
    }
    prevSendingKeysRef.current = nextSendingKeys;
    if (pageLocation.pathname !== '/') {
      mountedRouteRef.current = true;
    }
    const nextRoot = entry.root;
    if (isInitialMount || isFirstRealRoute || (!locationChanged && !hasNewSending)) {
      startTransition(() => {
        nextRoot.render(tree);
      });
    } else {
      nextRoot.render(tree);
    }
  }, [tree, pageLocation, chiefRootApi]);

  useLayoutEffect(() => {
    const hostEl = hostRef.current;
    if (hostEl === null) return;
    const active = bgRoots.get(hostEl);
    if (active?.pendingUnmount != null) {
      active.pendingUnmount.cancelled = true;
      active.pendingUnmount = null;
    }
    return () => {
      const entry = bgRoots.get(hostEl);
      if (entry === undefined) return;
      const token = { cancelled: false };
      entry.pendingUnmount = token;
      queueMicrotask(() => {
        if (token.cancelled) return;
        entry.root.unmount();
        bgRoots.delete(hostEl);
      });
    };
  }, []);

  return <div ref={hostRef} className="contents" inert={inert} />;
});

const SettingsModalSlot = memo(function SettingsModalSlot({
  SettingsDialog,
  section,
  closing,
  onAfterClose,
  dialog,
  dialogOpen,
  dialogTitle,
  dialogSize,
}: {
  SettingsDialog: ComponentType<SettingsDialogProps>;
  section: string | null;
  closing: boolean;
  onAfterClose: () => void;
  dialog: ReactNode;
  dialogOpen: boolean;
  dialogTitle: string;
  dialogSize: 'form' | 'page';
}) {
  const { t } = useI18n();
  const renderErrorFrame = useCallback(
    (fallback: ReactNode) => (
      <DialogShell title={t('设置')} size="m" onClose={onAfterClose}>
        {fallback}
      </DialogShell>
    ),
    [t, onAfterClose],
  );
  if (section !== null) {
    return (
      <SubtreeErrorBoundary resetKey={section} frame={renderErrorFrame}>
        <Suspense
          fallback={
            <DelayedDialogFallback
              title={t('设置')}
              size="page"
              onClose={onAfterClose}
              testId="settings-loading-dialog"
            />
          }
        >
          <SettingsDialog open={!closing} section={section} onClose={onAfterClose} />
        </Suspense>
      </SubtreeErrorBoundary>
    );
  }
  return (
    <RouteDialogCloseProvider value={onAfterClose}>
      <Suspense
        fallback={
          <DelayedDialogFallback
            open={dialogOpen}
            title={dialogTitle}
            size={dialogSize}
            onClose={onAfterClose}
            testId="route-dialog-loading"
          />
        }
      >
        {dialog}
      </Suspense>
    </RouteDialogCloseProvider>
  );
});

function isSettingsRedirectState(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    'settingsRedirect' in state &&
    state.settingsRedirect === true
  );
}

function sameLocationTarget(
  a: Pick<Location, 'pathname' | 'search' | 'hash'> | null | undefined,
  b: Pick<Location, 'pathname' | 'search' | 'hash'>,
): boolean {
  return a != null && a.pathname === b.pathname && a.search === b.search && a.hash === b.hash;
}

export function ChiefRoot({
  routes,
  dialogRoutes,
  SettingsDialog,
}: {
  routes: RouteObject[];
  dialogRoutes: RouteObject[];
  SettingsDialog: ComponentType<SettingsDialogProps>;
}) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const liveData = useLiveData();
  const bootstrapPending = useContext(BootstrapGateContext);
  const machineIdentity = useContext(MachineIdentityContext);
  const dataRouterCtx = useContext(UNSAFE_DataRouterContext);
  const navigationCtx = useContext(UNSAFE_NavigationContext);
  const routeLocation = useLocation();
  const settings = useSettingsOverlay(dialogRoutes);
  const rawPagePathname = settings.pageLocation.pathname ?? '/app';
  const rawPageSearch = settings.pageLocation.search ?? '';
  const rawPageHash = settings.pageLocation.hash ?? '';
  const rawPageState = settings.pageLocation.state ?? null;
  const rawPageKey = settings.pageLocation.key ?? 'default';
  const stablePageLocation = useMemo<Location>(
    () => ({
      pathname: rawPagePathname,
      search: rawPageSearch,
      hash: rawPageHash,
      state: rawPageState,
      key: rawPageKey,
    }),
    [rawPagePathname, rawPageSearch, rawPageHash, rawPageState, rawPageKey],
  );
  const realLocationCtx = useContext(UNSAFE_LocationContext);
  const realRouteCtx = useContext(UNSAFE_RouteContext);
  const lastPageLocationCtxRef = useRef<ContextType<typeof UNSAFE_LocationContext>>(null);
  const pageBeforeLastLocationCtxRef = useRef<ContextType<typeof UNSAFE_LocationContext>>(null);
  const lastPageRouteCtxRef = useRef<ContextType<typeof UNSAFE_RouteContext>>(null);
  const pageBeforeLastRouteCtxRef = useRef<ContextType<typeof UNSAFE_RouteContext>>(null);
  const frozenOpenRouteCtxRef = useRef<ContextType<typeof UNSAFE_RouteContext>>(null);
  const undoneRedirectCtxRef = useRef<Location | null>(null);
  if (!settings.open && realLocationCtx != null) {
    frozenOpenRouteCtxRef.current = null;
    if (lastPageLocationCtxRef.current?.location !== realLocationCtx.location) {
      pageBeforeLastLocationCtxRef.current = lastPageLocationCtxRef.current;
      lastPageLocationCtxRef.current = realLocationCtx;
      pageBeforeLastRouteCtxRef.current = lastPageRouteCtxRef.current;
      lastPageRouteCtxRef.current = realRouteCtx;
    }
  } else if (
    settings.open &&
    isSettingsRedirectState(routeLocation.state) &&
    undoneRedirectCtxRef.current !== routeLocation
  ) {
    undoneRedirectCtxRef.current = routeLocation;
    lastPageLocationCtxRef.current = pageBeforeLastLocationCtxRef.current;
    lastPageRouteCtxRef.current = pageBeforeLastRouteCtxRef.current;
  }
  const fallbackPageLocationCtx = useMemo(
    () => ({
      location: stablePageLocation,
      navigationType: NavigationType.Pop,
    }),
    [stablePageLocation],
  );
  const matchedPageLocationCtx = sameLocationTarget(
    lastPageLocationCtxRef.current?.location,
    stablePageLocation,
  )
    ? lastPageLocationCtxRef.current
    : null;
  const pageLocationCtx = settings.open
    ? (matchedPageLocationCtx ?? fallbackPageLocationCtx)
    : realLocationCtx;
  if (settings.open && matchedPageLocationCtx == null && frozenOpenRouteCtxRef.current == null) {
    frozenOpenRouteCtxRef.current = realRouteCtx;
  }
  const pageRouteCtx = settings.open
    ? matchedPageLocationCtx != null
      ? (lastPageRouteCtxRef.current ?? frozenOpenRouteCtxRef.current ?? realRouteCtx)
      : (frozenOpenRouteCtxRef.current ?? realRouteCtx)
    : realRouteCtx;
  const pathname = stablePageLocation.pathname;
  const search = stablePageLocation.search;
  const searchParams = useMemo(() => new URLSearchParams(search), [search]);
  const dialogOrNone = useMemo(
    () => [...dialogRoutes, { path: '*', element: null }],
    [dialogRoutes],
  );
  const dialog = useRoutes(dialogOrNone);
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const fixture = resolveScenario(searchParams);
  const onHome = pathname === '/app';
  const chiefParam = searchParams.get('chief');
  useEffect(() => {
    if (!onHome && chiefParam !== null) {
      navigateRef.current({ pathname: '/app', search }, { replace: true });
    }
  }, [onHome, chiefParam, search]);
  const deepLink = useMemo(
    () => ({
      threadId: onHome ? chiefParam : null,
      onConsumed: (resolvedProjectId?: string | null) => {
        if (!onHome || chiefParam === null) return;
        const liveSearch =
          typeof window !== 'undefined' && window.location.pathname === '/app'
            ? window.location.search
            : search;
        const rest = new URLSearchParams(liveSearch);
        rest.delete('chief');
        if (
          typeof resolvedProjectId === 'string' &&
          resolvedProjectId.trim() !== '' &&
          !rest.has('project')
        ) {
          rest.set('project', resolvedProjectId);
        }
        const next = rest.toString();
        navigateRef.current(next === '' ? '/app' : `?${next}`, { replace: true });
      },
    }),
    [onHome, chiefParam, search],
  );
  const { teamId } = liveData;
  const surface = useChiefSurface(fixture, deepLink, stablePageLocation);
  useOverlayFocusRestore(settings.open);
  useCoordinatorKeys();
  useSettingsKey();
  useDesktopPageKeys();
  const pendingQuestions = useMemo(
    () =>
      originChiefQuestions(surface.chiefData.stream ?? [], {
        teamId: teamId ?? 'local',
        conversationId: surface.chiefData.threadId ?? 'chief',
        title: surface.chiefData.threadTitle,
      }),
    [surface.chiefData.stream, surface.chiefData.threadId, surface.chiefData.threadTitle, teamId],
  );
  const api = useMemo<ChiefRootApi>(
    () => ({
      surface,
      pendingQuestions,
    }),
    [surface, pendingQuestions],
  );
  const dialogMeta = routeDialogFallbackMeta(routeLocation.pathname, t);
  const [closingSettingsSection, setClosingSettingsSection] = useState<string | null>(null);
  const lastSettingsSectionRef = useRef<string | null>(settings.section);
  if (settings.section !== null) {
    lastSettingsSectionRef.current = settings.section;
  }
  useLayoutEffect(() => {
    if (settings.section !== null || dialog !== null) {
      if (dialog !== null) lastSettingsSectionRef.current = null;
      setClosingSettingsSection(null);
      return;
    }
    const prev = lastSettingsSectionRef.current;
    if (prev === null) return;
    lastSettingsSectionRef.current = null;
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;
    setClosingSettingsSection(prev);
    const timer = window.setTimeout(() => setClosingSettingsSection(null), 105);
    return () => window.clearTimeout(timer);
  }, [dialog, settings.section]);
  useEffect(() => {
    return scheduleWorkbenchChunkWarmup();
  }, []);
  const renderedSettingsSection = settings.section ?? closingSettingsSection;
  const hasLocationShadow = LocationProvider != null && pageLocationCtx != null;
  const closeSettingsRef = useRef(settings.close);
  closeSettingsRef.current = settings.close;
  const onCloseSettings = useCallback(() => {
    closeSettingsRef.current();
  }, []);
  const updatesBridge = desktopUpdates();
  const hasRemoteUpdateToast =
    updatesBridge !== null &&
    typeof updatesBridge.remoteState === 'function' &&
    typeof updatesBridge.subscribeRemote === 'function';
  return (
    <TooltipProvider delay={500}>
      <ChiefRootContext.Provider value={api}>
        <DesktopActivityReporter />
        <DesktopTraySyncHost />
        <Suspense>
          {hasRemoteUpdateToast && <RemoteUpdateToasts />}
          {renderedSettingsSection === null && <AccountDialogsHost />}
        </Suspense>
        <BackgroundPageHost
          routes={routes}
          pageLocation={stablePageLocation}
          inert={settings.open}
          useAmbientLocation={hasLocationShadow}
          queryClient={queryClient}
          locale={locale}
          bootstrapPending={bootstrapPending}
          liveData={liveData}
          machineIdentity={machineIdentity}
          chiefRootApi={api}
          dataRouterCtx={dataRouterCtx}
          navigationCtx={navigationCtx}
          pageRouteCtx={pageRouteCtx}
          pageLocationCtx={pageLocationCtx}
        />
        <SettingsModalSlot
          SettingsDialog={SettingsDialog}
          section={renderedSettingsSection}
          closing={settings.section === null}
          onAfterClose={onCloseSettings}
          dialog={renderedSettingsSection !== null ? null : dialog}
          dialogOpen={renderedSettingsSection === null && dialog !== null}
          dialogTitle={renderedSettingsSection !== null ? '' : dialogMeta.title}
          dialogSize={renderedSettingsSection !== null ? 'page' : dialogMeta.size}
        />
      </ChiefRootContext.Provider>
    </TooltipProvider>
  );
}
