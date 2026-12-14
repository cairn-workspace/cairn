import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Outlet, useLocation } from 'react-router';
import { MachineIdentityContext } from '../components/machine-label.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { toastError } from '../components/ui/toaster.js';
import { DemoBanner } from '../demo/demo-banner.js';
import { DEMO_MODE } from '../demo/demo-gate.js';
import { USER_NAME } from '../fixtures/core.js';
import {
  loadScenarioFixtures,
  resolveScenario,
  SCENARIO_PARAM,
  SCENARIOS_ENABLED,
} from '../fixtures/scenario.js';
import { currentEnDict } from '../i18n/dict.js';
import { activeLocale } from '../i18n/locale.js';
import { useI18n } from '../i18n/provider.js';
import { translate } from '../i18n/translate.js';
import { errorWasSurfaced } from '../lib/mutation-error-report.js';
import { useClientPresence } from '../pwa/thread-presence.js';
import { settingsSectionOf } from '../settings/settings-href.js';
import { BOOTSTRAP_QUERY_KEY, hydrateBootstrapCache, isBootstrapPayload } from './bootstrap.js';
import { ApiError, api } from './client.js';
import { useConnectionOutage } from './connection-state.js';
import { BootstrapGateContext, useInstance, useMachines, useSession } from './hooks.js';
import { refreshQueriesOnGateClose } from './invalidate.js';
import { isFixtureMode } from './mode.js';
import {
  currentBuildBuster,
  hydratePersistedQueryClient,
  installQueryCachePersistence,
  PERSIST_MAX_AGE_MS,
} from './query-persist.js';

const TeamStreamHost = lazy(() =>
  import('./sse.js').then((m) => ({
    default: function TeamStreamHost({
      teamId,
      live,
    }: {
      teamId: string | undefined;
      live: boolean;
    }) {
      m.useTeamStream(teamId, live);
      return null;
    },
  })),
);

export interface CurrentUser {
  displayName: string;
  avatarUrl: string | null;
}

const FIXTURE_USER: CurrentUser = { displayName: USER_NAME, avatarUrl: null };

export interface LiveData {
  live: boolean;
  teamId: string | undefined;
  userName: string;
  user: CurrentUser;
  instanceQuery: { isError: boolean; isFetching: boolean; refetch: () => unknown } | undefined;
}

export const LiveDataContext = createContext<LiveData>({
  live: false,
  teamId: undefined,
  userName: '我',
  user: FIXTURE_USER,
  instanceQuery: undefined,
});

export function useLiveData(): LiveData {
  return useContext(LiveDataContext);
}

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: { action: string };
  }
}

export function createProductQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      mutations: {
        onError: (error, _variables, _result, context) => {
          setTimeout(() => {
            if (errorWasSurfaced(error)) return;
            const locale = activeLocale();
            const action = context?.meta?.action;
            const dict = currentEnDict();
            toastError(
              action === undefined
                ? translate(locale, dict, '操作失败，请重试。')
                : translate(locale, dict, '{action}失败', {
                    action: translate(locale, dict, action),
                  }),
              error,
            );
          }, 0);
        },
      },
      queries: {
        refetchOnWindowFocus: false,
        retry: (failureCount, error) =>
          failureCount < 1 && !(error instanceof ApiError && error.status === 401),
        staleTime: 2_000,
        gcTime: PERSIST_MAX_AGE_MS,
      },
    },
  });
}

const queryClient = createProductQueryClient();
hydratePersistedQueryClient(queryClient, { buster: currentBuildBuster() });

export function ApiProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const buster = currentBuildBuster();
    const stopGate = refreshQueriesOnGateClose(queryClient);
    const stopPersist = installQueryCachePersistence(queryClient, { buster });
    return () => {
      stopGate();
      stopPersist();
    };
  }, []);
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

export function LiveDataBridge({
  onLiveReady,
}: {
  onLiveReady?: (qc: QueryClient, teamId: string) => (() => void) | undefined;
} = {}) {
  const { pathname, search } = useLocation();
  const searchParams = useMemo(() => new URLSearchParams(search), [search]);
  const live = useMemo(() => !isFixtureMode(searchParams), [searchParams]);
  const [fixturesReady, setFixturesReady] = useState(false);
  useEffect(() => {
    if (live || fixturesReady) return;
    let on = true;
    void loadScenarioFixtures().then(() => {
      if (on) setFixturesReady(true);
    });
    return () => {
      on = false;
    };
  }, [live, fixturesReady]);
  const qc = useQueryClient();
  const bootstrapQ = useQuery({
    queryKey: BOOTSTRAP_QUERY_KEY,
    queryFn: async () => {
      const raw = await api.get<unknown>('/api/bootstrap');
      if (!isBootstrapPayload(raw)) return null;
      hydrateBootstrapCache(qc, raw);
      return raw;
    },
    enabled: live,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const bootstrapPending = live && bootstrapQ.isPending;
  const readyAfterBootstrap = live && !bootstrapPending;
  const instance = useInstance(readyAfterBootstrap);
  const session = useSession(readyAfterBootstrap);
  const teamId = instance.data?.instance?.id;
  const machines = useMachines(teamId, readyAfterBootstrap);
  useClientPresence(teamId, live);
  useEffect(
    () => (live && teamId !== undefined ? onLiveReady?.(qc, teamId) : undefined),
    [live, onLiveReady, qc, teamId],
  );
  const outage = useConnectionOutage();
  const { t } = useI18n();
  const showOverlayBadge =
    live &&
    pathname !== '/app' &&
    settingsSectionOf(pathname) === null &&
    (outage.phase === 'reconnecting' || outage.phase === 'long-outage');
  const value = useMemo<LiveData>(
    () => ({
      live,
      teamId,
      userName: session.data?.displayName ?? t('我'),
      user: live
        ? {
            displayName: session.data?.displayName ?? USER_NAME,
            avatarUrl: session.data?.avatarUrl ?? null,
          }
        : FIXTURE_USER,
      instanceQuery: live ? instance : undefined,
    }),
    [live, teamId, session.data, instance, t],
  );
  const scenarioId =
    live || !SCENARIOS_ENABLED ? null : new URLSearchParams(search).get(SCENARIO_PARAM);
  return (
    <BootstrapGateContext.Provider value={bootstrapPending}>
      <LiveDataContext.Provider value={value}>
        {live && teamId !== undefined ? (
          <Suspense fallback={null}>
            <TeamStreamHost teamId={teamId} live={live} />
          </Suspense>
        ) : null}
        {showOverlayBadge && (
          <div
            role="status"
            className="fixed top-2 right-3 z-(--z-dialog) flex items-center gap-1.5"
          >
            <Badge variant="secondary" className="bg-popover text-muted-foreground transition-none">
              {t('无法连接服务器')}
            </Badge>
            <Button
              variant="ghost"
              size="sm"
              className="h-5 px-2 text-caption text-muted-foreground"
              onClick={outage.retryNow}
            >
              {t('立即重试')}
            </Button>
          </div>
        )}
        <MachineIdentityContext.Provider
          value={
            live
              ? (machines.data ?? [])
              : (resolveScenario(new URLSearchParams(search)).resources?.machines ?? [])
          }
        >
          {DEMO_MODE ? (
            <div className="flex h-full flex-col">
              <DemoBanner />
              <div data-slot="demo-body" className="relative min-h-0 flex-1 contain-layout">
                {fixturesReady ? <Outlet /> : null}
              </div>
            </div>
          ) : (
            <>
              {scenarioId != null && <FixtureModeChip id={scenarioId} />}
              {live || fixturesReady ? <Outlet /> : null}
            </>
          )}
        </MachineIdentityContext.Provider>
      </LiveDataContext.Provider>
    </BootstrapGateContext.Provider>
  );
}

function FixtureModeChip({ id }: { id: string }) {
  const { t } = useI18n();
  return (
    <div className="fixture-mode-chip pointer-events-none fixed hidden md:block top-2 right-3 z-40 rounded-full bg-popover px-3 py-1 text-caption text-muted-foreground ring-1 ring-foreground/10">
      {t('示例数据（场景 {id}）', { id })}
    </div>
  );
}
