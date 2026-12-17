import {
  type ComponentType,
  createContext,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type RouteObject, useLocation, useNavigate, useRoutes } from 'react-router';
import { useLiveData } from '../api/provider.js';
import { ArtifactHost } from '../board/artifact/artifact-host.js';
import { coordinatorSearch, useOpenComposer } from '../board/open-composer.js';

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

import { DelayedDialogFallback, DelayedRouteFrame } from '../components/loading-frames.js';
import { retryableLazy, SubtreeErrorBoundary } from '../components/subtree-error-boundary.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { TooltipProvider } from '../components/ui/tooltip.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { scheduleWorkbenchChunkWarmup } from '../lib/route-prefetch-bus.js';
import { RouteDialogCloseProvider } from '../overlay/route-dialog.js';
import { USAGE_PATH } from '../resources/hrefs.js';
import { SETTINGS_HREF, settingsSectionOf } from '../settings/settings-href.js';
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
    navigate({ pathname: SETTINGS_HREF, search: coordinatorSearch(search) });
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

export function ChiefRoot({
  routes,
  dialogRoutes,
  SettingsDialog,
}: {
  routes: RouteObject[];
  dialogRoutes: RouteObject[];
  SettingsDialog: ComponentType<SettingsDialogProps>;
}) {
  const { t } = useI18n();
  const routeLocation = useLocation();
  const settings = useSettingsOverlay(dialogRoutes);
  const { pathname = '/app', search = '' } = settings.pageLocation;
  const searchParams = useMemo(() => new URLSearchParams(search), [search]);
  const page = useRoutes(routes, settings.pageLocation);
  const dialogOrNone = useMemo(
    () => [...dialogRoutes, { path: '*', element: null }],
    [dialogRoutes],
  );
  const dialog = useRoutes(dialogOrNone);
  const navigate = useNavigate();
  const fixture = resolveScenario(searchParams);
  const onHome = pathname === '/app';
  const chiefParam = searchParams.get('chief');
  useEffect(() => {
    if (!onHome && chiefParam !== null) navigate({ pathname: '/app', search }, { replace: true });
  }, [onHome, chiefParam, search, navigate]);
  const deepLink = useMemo(
    () => ({
      threadId: onHome ? chiefParam : null,
      onConsumed: () => {
        if (!onHome || chiefParam === null) return;
        const liveSearch =
          typeof window !== 'undefined' && window.location.pathname === '/app'
            ? window.location.search
            : search;
        const rest = new URLSearchParams(liveSearch);
        rest.delete('chief');
        const next = rest.toString();
        navigate(next === '' ? '/app' : `?${next}`, { replace: true });
      },
    }),
    [onHome, chiefParam, searchParams, navigate],
  );
  const { teamId } = useLiveData();
  const surface = useChiefSurface(fixture, deepLink);
  useOverlayFocusRestore(settings.open);
  useCoordinatorKeys();
  useSettingsKey();
  useDesktopPageKeys();
  useDesktopActivityReport();
  useDesktopTraySync();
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
  return (
    <TooltipProvider delay={500}>
      <ChiefRootContext.Provider value={api}>
        <Suspense>
          <RemoteUpdateToasts />
          {renderedSettingsSection === null && <AccountDialogsHost />}
        </Suspense>
        <ArtifactHost>
          <div className="contents" inert={settings.open}>
            <Suspense fallback={<DelayedRouteFrame />}>{page}</Suspense>
          </div>
          {renderedSettingsSection !== null ? (
            <SubtreeErrorBoundary
              resetKey={renderedSettingsSection}
              frame={(fallback) => (
                <DialogShell title={t('设置')} size="m" onClose={settings.close}>
                  {fallback}
                </DialogShell>
              )}
            >
              <Suspense
                fallback={
                  <DelayedDialogFallback
                    title={t('设置')}
                    size="page"
                    onClose={settings.close}
                    testId="settings-loading-dialog"
                  />
                }
              >
                <SettingsDialog
                  open={settings.section !== null}
                  section={renderedSettingsSection}
                  onClose={settings.close}
                />
              </Suspense>
            </SubtreeErrorBoundary>
          ) : (
            <RouteDialogCloseProvider value={settings.close}>
              <Suspense
                fallback={
                  <DelayedDialogFallback
                    open={dialog !== null}
                    title={dialogMeta.title}
                    size={dialogMeta.size}
                    onClose={settings.close}
                    testId="route-dialog-loading"
                  />
                }
              >
                {dialog}
              </Suspense>
            </RouteDialogCloseProvider>
          )}
        </ArtifactHost>
      </ChiefRootContext.Provider>
    </TooltipProvider>
  );
}
