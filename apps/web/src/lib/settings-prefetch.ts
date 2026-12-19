import type { OwnerPasswordState } from '@cairn/shared';
import type { FetchQueryOptions, QueryClient, QueryKey } from '@tanstack/react-query';
import { frequentModelsQuery } from '../api/frequent-models.js';
import {
  machinesQuery,
  mcpServersQuery,
  modelSourcesQuery,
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
import { desktopHost, desktopMacosUnlock } from '../desktop-shell.js';
import {
  loadCachedHostStatus,
  loadCachedMacosUnlockStatus,
} from '../resources/desktop-host-cache.js';

const warmedChunks = new Set<string>();

export function warmupChunk(key: string, load: () => Promise<unknown>): void {
  if (warmedChunks.has(key)) return;
  warmedChunks.add(key);
  void load().catch(() => {
    warmedChunks.delete(key);
  });
}

export function logPrefetchFailure(error: unknown): void {
  console.debug('cairn: route prefetch failed', error);
}

export function evictObserverlessError(qc: QueryClient, queryKey: QueryKey): void {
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

export function prefetchQueryQuiet<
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
      if (qc !== undefined) {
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
      void loadCachedMacosUnlockStatus(desktopMacosUnlock());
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
