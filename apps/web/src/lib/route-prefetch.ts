import type { ChiefThread, OwnerPasswordState } from '@cairn/shared';
import type { FetchQueryOptions, QueryClient, QueryKey } from '@tanstack/react-query';
import { frequentModelsQuery } from '../api/frequent-models.js';
import {
  chiefQuery,
  conversationMessagesQuery,
  machinesQuery,
  mcpServersQuery,
  modelSourcesQuery,
  PREFETCH_FRESH_MS,
  providersQuery,
  serverVersionQuery,
  sessionQuery,
  skillsQuery,
} from '../api/hooks.js';
import { modelRoutingQuery } from '../api/model-routing.js';
import { routingSettingsQuery } from '../api/routing-settings.js';
import {
  clerkAuthConfigQuery,
  composioAppsQuery,
  githubConnectorQuery,
  imConnectionsQuery,
  imPairingRequestsQuery,
  mcpConnectorsQuery,
  ownerPasswordStateQuery,
  pairingGrantsQuery,
  remoteDevicesQuery,
  remoteRoutesQuery,
  secretsQuery,
  serverAccountsQuery,
} from '../api/settings-queries.js';
import { conversationUsageQuery, dailyUsageQuery } from '../api/usage-daily.js';
import { desktopHost, desktopMacosUnlock } from '../desktop-shell.js';
import {
  loadCachedHostStatus,
  loadCachedMacosUnlockStatus,
} from '../resources/desktop-host-cache.js';
import { storedSettingsSection } from '../settings/settings-href.js';
import { USAGE_FETCH_DAYS } from '../usage/usage-model.js';

const warmedChunks = new Set<string>();

function warmupChunk(key: string, load: () => Promise<unknown>): void {
  if (warmedChunks.has(key)) return;
  warmedChunks.add(key);
  void load().catch(() => {
    warmedChunks.delete(key);
  });
}

function resolveTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function isSaveDataEnabled(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return conn?.saveData === true;
}

function logPrefetchFailure(error: unknown): void {
  console.debug('cairn: route prefetch failed', error);
}

function evictObserverlessError(qc: QueryClient, queryKey: QueryKey): void {
  const query = qc.getQueryCache().find({ queryKey, exact: true });
  if (
    query !== undefined &&
    query.state.status === 'error' &&
    query.state.data === undefined &&
    query.getObserversCount() === 0
  ) {
    qc.getQueryCache().remove(query);
  }
}

function prefetchQueryQuiet<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(qc: QueryClient, options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>): void {
  const existing = qc.getQueryCache().find({ queryKey: options.queryKey, exact: true });
  if (
    existing !== undefined &&
    existing.getObserversCount() > 0 &&
    existing.state.status === 'error'
  ) {
    return;
  }
  void qc.prefetchQuery(options).then(() => {
    evictObserverlessError(qc, options.queryKey);
  });
}

export function prefetchSettingsShell(qc?: QueryClient, teamId?: string): void {
  const section = storedSettingsSection();
  warmupChunk('settings-shell', () => import('../settings/settings-page.js'));
  void import('../settings/settings-page.js')
    .then((m) => m.preloadSettingsSectionModule(section))
    .catch(logPrefetchFailure);
  prefetchSettingsSection(section, qc, teamId);
  if (qc !== undefined) {
    prefetchQueryQuiet(qc, serverVersionQuery());
  }
}

export function prefetchSettingsSection(section: string, qc?: QueryClient, teamId?: string): void {
  switch (section) {
    case 'account':
      warmupChunk('settings-account', () => import('../routes/account-page.js'));
      if (qc !== undefined) {
        prefetchQueryQuiet(qc, sessionQuery());
        prefetchQueryQuiet(qc, serverVersionQuery());
      }
      return;
    case 'routing':
      warmupChunk('settings-routing', () => import('../resources/model-routing-page.js'));
      if (qc !== undefined && teamId !== undefined) {
        prefetchQueryQuiet(qc, routingSettingsQuery(teamId));
        prefetchQueryQuiet(qc, modelSourcesQuery(teamId));
        prefetchQueryQuiet(qc, providersQuery(teamId));
        prefetchQueryQuiet(qc, modelRoutingQuery(teamId));
        prefetchQueryQuiet(qc, frequentModelsQuery(teamId));
        prefetchQueryQuiet(qc, serverAccountsQuery(teamId));
      }
      return;
    case 'machines':
      warmupChunk('settings-machines', () => import('../resources/machines-page.js'));
      void loadCachedHostStatus(desktopHost());
      void loadCachedMacosUnlockStatus(desktopMacosUnlock());
      if (qc !== undefined) {
        prefetchQueryQuiet(qc, serverVersionQuery());
        if (teamId !== undefined) prefetchQueryQuiet(qc, machinesQuery(teamId));
      }
      return;
    case 'skills':
      warmupChunk('settings-skills', () => import('../resources/skills-page.js'));
      if (qc !== undefined && teamId !== undefined) prefetchQueryQuiet(qc, skillsQuery(teamId));
      return;
    case 'mcp':
      warmupChunk('settings-mcp', () => import('../resources/mcp-servers-page.js'));
      void import('../resources/connect-apps/composio-snapshot.js')
        .then((m) => m.loadComposioSnapshot())
        .catch(logPrefetchFailure);
      if (qc !== undefined && teamId !== undefined) {
        prefetchQueryQuiet(qc, mcpServersQuery(teamId));
        prefetchQueryQuiet(qc, mcpConnectorsQuery(teamId));
        prefetchQueryQuiet(qc, githubConnectorQuery(teamId));
        prefetchQueryQuiet(qc, composioAppsQuery(teamId));
      }
      return;
    case 'secrets':
      warmupChunk('settings-secrets', () => import('../resources/secrets-page.js'));
      if (qc !== undefined && teamId !== undefined) prefetchQueryQuiet(qc, secretsQuery(teamId));
      return;
    case 'remote':
      warmupChunk('settings-remote', () => import('../routes/remote-access-page.js'));
      if (qc !== undefined) {
        prefetchQueryQuiet(qc, remoteRoutesQuery());
        prefetchQueryQuiet(qc, clerkAuthConfigQuery());
        const pwOptions = ownerPasswordStateQuery();
        const existingPw = qc.getQueryCache().find({ queryKey: pwOptions.queryKey, exact: true });
        if (
          existingPw === undefined ||
          existingPw.getObserversCount() === 0 ||
          existingPw.state.status !== 'error'
        ) {
          void qc.prefetchQuery(pwOptions).then(() => {
            evictObserverlessError(qc, pwOptions.queryKey);
            const state = qc.getQueryData<OwnerPasswordState>(pwOptions.queryKey);
            if (state?.available !== false) {
              prefetchQueryQuiet(qc, remoteDevicesQuery());
              prefetchQueryQuiet(qc, pairingGrantsQuery());
            }
          });
        }
      }
      return;
    case 'im':
      warmupChunk('settings-im', () => import('../routes/im-page.js'));
      if (qc !== undefined && teamId !== undefined) {
        prefetchQueryQuiet(qc, imConnectionsQuery(teamId));
        prefetchQueryQuiet(qc, imPairingRequestsQuery(teamId));
      }
      return;
    default:
      return;
  }
}

export function prefetchUsageRoute(qc?: QueryClient, teamId?: string): void {
  warmupChunk('route-usage', () => import('../routes/usage-page.js'));
  if (qc !== undefined && teamId !== undefined) {
    const tz = resolveTimeZone();
    prefetchQueryQuiet(qc, dailyUsageQuery(teamId, USAGE_FETCH_DAYS, tz));
    prefetchQueryQuiet(qc, conversationUsageQuery(teamId));
  }
}

export function prefetchNewProjectRoute(): void {
  warmupChunk('route-project-new', () => import('../pages/project-new-page.js'));
}

export function prefetchProjectSettingsRoute(qc?: QueryClient, teamId?: string): void {
  warmupChunk('route-project-settings', () => import('../pages/project-settings-page.js'));
  if (qc !== undefined && teamId !== undefined) {
    prefetchQueryQuiet(qc, routingSettingsQuery(teamId));
  }
}

export function prefetchRunTraceRoute(): void {
  warmupChunk('route-run-trace', () => import('../runs/run-trace.js'));
}

function scheduleIdleSteps(steps: Array<() => void>, initialDelayMs: number): () => void {
  if (isSaveDataEnabled()) return () => {};
  let cancelled = false;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let index = 0;

  const scheduleNext = (delayMs: number) => {
    if (cancelled || index >= steps.length) return;
    const step = () => {
      timerId = null;
      idleId = null;
      if (cancelled || isSaveDataEnabled()) return;
      const fn = steps[index];
      index += 1;
      fn?.();
      if (index < steps.length) scheduleNext(48);
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      if (delayMs > 0) {
        timerId = setTimeout(() => {
          timerId = null;
          if (!cancelled) idleId = window.requestIdleCallback(step, { timeout: 2000 });
        }, delayMs);
      } else {
        idleId = window.requestIdleCallback(step, { timeout: 2000 });
      }
    } else {
      timerId = setTimeout(step, Math.max(delayMs, 48));
    }
  };

  scheduleNext(initialDelayMs);

  return () => {
    cancelled = true;
    if (
      idleId !== null &&
      typeof window !== 'undefined' &&
      typeof window.cancelIdleCallback === 'function'
    ) {
      window.cancelIdleCallback(idleId);
    }
    if (timerId !== null) clearTimeout(timerId);
  };
}

let workbenchWarmupDone = false;

export function scheduleWorkbenchChunkWarmup(): () => void {
  if (workbenchWarmupDone || isSaveDataEnabled()) return () => {};
  workbenchWarmupDone = true;
  return scheduleIdleSteps(
    [
      () => warmupChunk('route-run-trace', () => import('../runs/run-trace.js')),
      () => warmupChunk('settings-shell', () => import('../settings/settings-page.js')),
      () => prefetchSettingsSection(storedSettingsSection()),
      () => prefetchNewProjectRoute(),
      () => prefetchProjectSettingsRoute(),
    ],
    450,
  );
}

export function prefetchProjectChannel(qc: QueryClient, teamId: string, projectId: string): void {
  const channel = qc
    .getQueryData<ChiefThread[]>(['chiefThreads', teamId])
    ?.find((thread) => thread.projectId === projectId);
  if (channel === undefined) return;
  prefetchQueryQuiet(qc, chiefQuery(teamId, channel.id));
  const messagesOptions = {
    ...conversationMessagesQuery(channel.id),
    staleTime: PREFETCH_FRESH_MS,
  };
  void qc.prefetchInfiniteQuery(messagesOptions).then(() => {
    evictObserverlessError(qc, messagesOptions.queryKey);
  });
}

export function scheduleIdlePrefetch(qc: QueryClient, teamId: string): () => void {
  return scheduleIdleSteps(
    [
      () => warmupChunk('settings-shell', () => import('../settings/settings-page.js')),
      () => prefetchSettingsSection(storedSettingsSection(), qc, teamId),
      () => prefetchUsageRoute(),
      () => prefetchNewProjectRoute(),
      () => prefetchProjectSettingsRoute(),
      () => warmupChunk('route-run-trace', () => import('../runs/run-trace.js')),
    ],
    400,
  );
}
