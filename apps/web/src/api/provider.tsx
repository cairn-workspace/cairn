import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Outlet, useLocation } from 'react-router';
import {
  MachineIdentityContext,
  type NamedMachine,
} from '../components/machine-identity-context.js';

const OutageOverlayBadge = lazy(() =>
  import('../components/outage-overlay-badge.js').then((m) => ({
    default: m.OutageOverlayBadge,
  })),
);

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
import { holdReloadWhileMutating } from '../stale-build-reload.js';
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

import { useTeamStream } from './sse.js';

export interface CurrentUser {
  displayName: string;
  avatarUrl: string | null;
}

const FIXTURE_USER: CurrentUser = { displayName: USER_NAME, avatarUrl: null };
const EMPTY_MACHINES: readonly NamedMachine[] = [];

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
            const title =
              action === undefined
                ? translate(locale, dict, '操作失败，请重试。')
                : translate(locale, dict, '{action}失败', {
                    action: translate(locale, dict, action),
                  });
            void import('../components/ui/toaster.js').then(({ toastError }) => {
              toastError(title, error);
            });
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
    const stopHold = holdReloadWhileMutating(queryClient);
    return () => {
      stopGate();
      stopPersist();
      stopHold();
    };
  }, []);
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const OutageOverlayBadgeSlot = memo(function OutageOverlayBadgeSlot({ live }: { live: boolean }) {
  const { pathname } = useLocation();
  const outage = useConnectionOutage();
  const showOverlayBadge =
    live &&
    pathname !== '/app' &&
    settingsSectionOf(pathname) === null &&
    (outage.phase === 'reconnecting' || outage.phase === 'long-outage');
  if (!showOverlayBadge) return null;
  return (
    <Suspense fallback={null}>
      <OutageOverlayBadge retryNow={outage.retryNow} />
    </Suspense>
  );
});

export const LiveDataBridge = memo(function LiveDataBridge({
  onLiveReady,
}: {
  onLiveReady?: (qc: QueryClient, teamId: string) => (() => void) | undefined;
} = {}) {
  const { search } = useLocation();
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
  useTeamStream(teamId, live);
  useClientPresence(teamId, live);
  useEffect(
    () => (live && teamId !== undefined ? onLiveReady?.(qc, teamId) : undefined),
    [live, onLiveReady, qc, teamId],
  );
  const { t } = useI18n();
  const {
    data: instanceData,
    isError: instanceIsError,
    isFetching: instanceIsFetching,
    refetch: instanceRefetch,
  } = instance;
  const effectiveInstanceFetching =
    instanceData !== undefined && !instanceIsError ? false : instanceIsFetching;
  const instanceQuery = useMemo<LiveData['instanceQuery']>(
    () =>
      live
        ? {
            isError: instanceIsError,
            isFetching: effectiveInstanceFetching,
            refetch: instanceRefetch,
          }
        : undefined,
    [live, instanceIsError, effectiveInstanceFetching, instanceRefetch],
  );
  const displayName = session.data?.displayName;
  const avatarUrl = session.data?.avatarUrl ?? null;
  const value = useMemo<LiveData>(
    () => ({
      live,
      teamId,
      userName: displayName ?? t('我'),
      user: live
        ? {
            displayName: displayName ?? USER_NAME,
            avatarUrl,
          }
        : FIXTURE_USER,
      instanceQuery,
    }),
    [live, teamId, displayName, avatarUrl, instanceQuery, t],
  );
  const scenarioId = live || !SCENARIOS_ENABLED ? null : searchParams.get(SCENARIO_PARAM);
  const fixtureMachines = useMemo(
    () =>
      live
        ? EMPTY_MACHINES
        : fixturesReady
          ? (resolveScenario(searchParams).resources?.machines ?? EMPTY_MACHINES)
          : EMPTY_MACHINES,
    [live, searchParams, fixturesReady],
  );
  const machineIdentityValue = live ? (machines.data ?? EMPTY_MACHINES) : fixtureMachines;
  const outletTree = useMemo(
    () =>
      DEMO_MODE ? (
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
      ),
    [live, fixturesReady, scenarioId],
  );
  return (
    <BootstrapGateContext.Provider value={bootstrapPending}>
      <LiveDataContext.Provider value={value}>
        <OutageOverlayBadgeSlot live={live} />
        <MachineIdentityContext.Provider value={machineIdentityValue}>
          {outletTree}
        </MachineIdentityContext.Provider>
      </LiveDataContext.Provider>
    </BootstrapGateContext.Provider>
  );
});

function FixtureModeChip({ id }: { id: string }) {
  const { t } = useI18n();
  return (
    <div className="fixture-mode-chip pointer-events-none fixed hidden md:block top-2 right-3 z-40 rounded-full bg-popover px-3 py-1 text-caption text-muted-foreground ring-1 ring-foreground/10">
      {t('示例数据（场景 {id}）', { id })}
    </div>
  );
}
