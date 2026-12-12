import type {
  ArchivedSkill,
  ArtifactOfAttachment,
  AskUserAnswer,
  AskUserQuestionContent,
  ChiefThread,
  CodexDevicePollResponse,
  ComposioApps,
  ComposioAuthorizeResponse,
  ComposioConfigured,
  ComposioConnectBody,
  ComposioKeyBody,
  ComputerStep,
  ConversationMessagesResponse,
  CreateMcpConnectorBody,
  CreateProjectBody,
  CreateProviderBody,
  CreateScheduleBody,
  CreateSkillBody,
  DesignPageRecord,
  DesignVersionRecord,
  GithubConnectorDeviceStart,
  ImportSkillBody,
  MachineRecord,
  ManagedUpdateRuntime,
  McpConnectorRecord,
  McpOAuthRelayCancelBody,
  McpOAuthRelayCompleteBody,
  McpOAuthRelayResult,
  McpOAuthRelayStartResponse,
  McpServerRecord,
  MemoryCorrectionsResponse,
  MemoryEditBody,
  MemoryEditRecord,
  MemoryImportBody,
  MemoryImportCandidate,
  MemoryRecord,
  NotificationsResponse,
  OwnerPasswordState,
  PatchMachineBody,
  PatchMcpConnectorBody,
  PatchMemoryBody,
  PatchProjectBody,
  PatchProviderBody,
  PatchScheduleBody,
  PatchUserBody,
  ProbeProviderModelsRequest,
  ProjectRecord,
  RouteOverride,
  RunnerBootstrapJob,
  ScheduleRecord,
  SecretRequestAnswer,
  SetSecretBody,
  SkillRecord,
  StartMcpConnectorOAuthBody,
  TailnetBootstrapRetryBody,
  TailnetBootstrapStartBody,
  TailscaleAccess,
  TeamProviderTestResult,
  TeamRecord,
  TodoRecord,
  TranscriptRow,
  UpdateScheduleBody,
  UpdateSkillBody,
  WebRtcConfigResponse,
  XaiDevicePollResponse,
} from '@cairn/shared';
import {
  type BackupHealth,
  type BackupImportResult,
  backupHealthSchema,
  backupImportResultSchema,
  backupNotice,
  IN_PROGRESS_PHASES,
  isRegisteredMachine,
  NOTHING_TO_STOP,
  OWNER_PASSWORD_SETTING_PATH,
  SKILL_ENTRY_FILE,
  tasksQuerySchema,
} from '@cairn/shared';
import {
  type InfiniteData,
  InfiniteQueryObserver,
  infiniteQueryOptions,
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { InferResponseType } from 'hono/client';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { threadTurnInFlight } from '../chief/orchestration-inflight.js';
import { isServerUnreachable } from '../lib/error-copy.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { fetchWithSession, useAuth } from './auth.js';
import { ApiError, api } from './client.js';
import { computerQueryKeys } from './computer-query-scope.js';
import { cacheMessage } from './message-cache.js';
import { keepNewerProvider, keepNewerProviders } from './provider-freshness.js';
import { resumeRefreshDelayMs } from './resume-refresh-delay.js';
import { rpcClient, unwrapRpc } from './rpc.js';
import { applyTodoDoc, cachedTodo, optimisticTodo } from './team-stream-cache.js';
import { keepNewerTasks, keepNewerTodo, keepNewerTodos } from './todo-freshness.js';

const CHIEF_THREADS_INFLIGHT_POLL_MS = 3000;
const BACKUP_HEALTH_POLL_MS = 5 * 60 * 1000;
const STREAM_KEPT_FRESH_MS = 60_000;
export const PREFETCH_FRESH_MS = 10_000;
const COMPUTER_STEPS_REFRESH_MS = 2_000;

export type ProvidersEnvelope = InferResponseType<
  (typeof rpcClient.api.teams)[':id']['providers']['$get'],
  200
>;

function matchKeyPrefix(key: readonly unknown[], prefix: readonly unknown[]): boolean {
  if (prefix.length === 0 || key.length < prefix.length) return false;
  return prefix.every((part, index) => Object.is(key[index], part));
}

function invalidateKeys(qc: QueryClient, keys: readonly (readonly unknown[])[]): void {
  if (keys.length === 0) return;
  if (keys.length === 1) {
    void qc.invalidateQueries({ queryKey: keys[0] });
    return;
  }
  void qc.invalidateQueries({
    predicate: (query) => keys.some((prefix) => matchKeyPrefix(query.queryKey, prefix)),
  });
}

export const sessionQuery = () => ({
  queryKey: ['session'] as const,
  queryFn: () => unwrapRpc(rpcClient.api.user.me.$get()),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useSession = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...sessionQuery(),
    enabled: enabled && !waitingForBootstrap,
  });
};

export const BootstrapGateContext = createContext(false);

function useBootstrapWaiting(): boolean {
  return useContext(BootstrapGateContext);
}

export const useTeams = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['teams'],
    queryFn: () => unwrapRpc(rpcClient.api.teams.$get()),
    enabled: enabled && !waitingForBootstrap,
    staleTime: Number.POSITIVE_INFINITY,
  });
};

export const projectsQueryKey = (teamId: string | undefined) => ['projects', teamId] as const;

export const useProjects = (
  teamId: string | undefined,
  enabled: boolean,
  options: { includeArchived?: boolean } = {},
) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: projectsQueryKey(teamId),
    queryFn: () =>
      unwrapRpc(rpcClient.api.projects.$get({ query: { teamId, includeArchived: '1' } })),
    select: (records) =>
      options.includeArchived === true
        ? records
        : records.filter((record) => record.archivedAt == null),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export function useSearchResults(query: string, enabled: boolean, teamId?: string) {
  const debounced = useDebouncedValue(query, 250);
  const trimmed = debounced.trim();
  const result = useQuery({
    queryKey: ['search', teamId ?? null, trimmed],
    queryFn: ({ signal }) =>
      unwrapRpc(rpcClient.api.search.$get({ query: { q: trimmed } }, { init: { signal } })),
    enabled: enabled && trimmed !== '',
  });
  return {
    ...result,
    settledQuery: result.data !== undefined && !result.isError ? trimmed : undefined,
  };
}

function useDebouncedValue(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export const todosQuery = (teamId: string | undefined) => ({
  queryKey: ['todos', teamId],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    unwrapRpc(rpcClient.api.todos.$get({ query: { teamId } }, { init: { signal } })),
  structuralSharing: keepNewerTodos,
});

export const useTodos = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...todosQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const useArchivedTodos = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['todos', teamId, 'archived'],
    queryFn: ({ signal }) =>
      unwrapRpc(
        rpcClient.api.todos.$get({ query: { teamId, archived: '1' } }, { init: { signal } }),
      ),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const tasksQueryKey = (teamId: string | undefined) => ['tasks', teamId] as const;

export const tasksQuery = (teamId: string | undefined) => ({
  queryKey: tasksQueryKey(teamId),
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    tasksQuerySchema.parse(
      await unwrapRpc(
        rpcClient.api.tasks.$get({ query: { teamId, sectioned: '1' } }, { init: { signal } }),
      ),
    ),
  structuralSharing: keepNewerTasks,
});

export const useTasks = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...tasksQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export function findCachedTodo(qc: QueryClient, id: string | undefined): TodoRecord | undefined {
  if (id === undefined) return undefined;
  for (const [, rows] of qc.getQueriesData<TodoRecord[]>({ queryKey: ['todos'] })) {
    if (!Array.isArray(rows)) continue;
    const match = rows.find((todo) => todo.id === id);
    if (match !== undefined) return match;
  }
  return undefined;
}

export const todoQuery = (id: string | undefined) => ({
  queryKey: ['todo', id],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    unwrapRpc(rpcClient.api.todos[':id'].$get({ param: { id: id ?? '' } }, { init: { signal } })),
  structuralSharing: keepNewerTodo,
});

export const useTodo = (id: string | undefined, enabled: boolean) => {
  const qc = useQueryClient();
  return useQuery({
    ...todoQuery(id),
    enabled: enabled && id !== undefined,
    placeholderData: () => findCachedTodo(qc, id),
  });
};

export const conversationMessagesQuery = (conversationId: string | null | undefined) =>
  infiniteQueryOptions({
    queryKey: ['messages', conversationId, 'pages'],
    queryFn: ({ pageParam, signal }) =>
      unwrapRpc(
        rpcClient.api.conversations[':id'].messages.$get(
          {
            param: { id: conversationId ?? '' },
            query: pageParam !== null ? { before: pageParam } : {},
          },
          { init: { signal } },
        ),
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (typeof last.nextCursor === 'string' ? last.nextCursor : null),
  });

export function useWarmConversationMessages(
  retainedIds: readonly string[],
  prefetchId: string | null,
): void {
  const queryClient = useQueryClient();
  const retained = retainedIds.join('\n');
  useEffect(() => {
    if (retained === '') return;
    const releases = retained.split('\n').map((conversationId) =>
      new InfiniteQueryObserver(queryClient, {
        ...conversationMessagesQuery(conversationId),
        enabled: false,
      }).subscribe(() => {}),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [retained, queryClient]);
  useEffect(() => {
    if (prefetchId === null) return;
    void queryClient.prefetchInfiniteQuery({
      ...conversationMessagesQuery(prefetchId),
      staleTime: PREFETCH_FRESH_MS,
    });
  }, [prefetchId, queryClient]);
}

export function useConversationMessages(
  conversationId: string | null | undefined,
  enabled: boolean,
) {
  const query = useInfiniteQuery({
    ...conversationMessagesQuery(conversationId),
    enabled: enabled && conversationId != null,
  });
  const messages = useMemo(
    () =>
      [...(query.data?.pages ?? [])]
        .reverse()
        .flatMap<ConversationMessagesResponse['messages'][number]>((page) => page.messages),
    [query.data],
  );
  return { query, messages, newest: query.data?.pages[0] };
}

type MessagePages = InfiniteData<ConversationMessagesResponse, string | null>;

export async function keepNewestMessagesPage(
  queryClient: QueryClient,
  conversationId: string,
): Promise<void> {
  const queryKey = ['messages', conversationId, 'pages'];
  if ((queryClient.getQueryData<MessagePages>(queryKey)?.pages.length ?? 0) <= 1) return;
  await queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData<MessagePages>(queryKey, (data) =>
    data === undefined || data.pages.length <= 1
      ? data
      : { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
  );
}

export const useSchedules = (enabled: boolean) =>
  useQuery({
    queryKey: SCHEDULES_KEY,
    queryFn: ({ signal }) =>
      unwrapRpc(rpcClient.api.schedules.$get({ query: {} }, { init: { signal } })),
    enabled,
  });

export const useAutomationRuns = (scheduleId: string | null, enabled: boolean) =>
  useQuery({
    queryKey: ['automation-runs', scheduleId],
    queryFn: ({ signal }) =>
      unwrapRpc(
        rpcClient.api.schedules[':id'].runs.$get(
          { param: { id: scheduleId ?? '' }, query: { limit: '5' } },
          { init: { signal } },
        ),
      ),
    enabled: enabled && scheduleId !== null,
  });

export function registeredMachines(machines: MachineRecord[]): MachineRecord[] {
  return machines.filter(isRegisteredMachine);
}

export const machinesQuery = (teamId: string | undefined) => ({
  queryKey: ['machines', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id'].machines.$get({ param: { id: teamId ?? '' } })),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useMachines = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...machinesQuery(teamId),
    select: registeredMachines,
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export function useComputerSteps(teamId: string | undefined, enabled: boolean) {
  const auth = useAuth();
  return useQuery({
    queryKey: computerQueryKeys(teamId, auth.generation).steps,
    queryFn: async () => (await api.get<{ steps: ComputerStep[] }>('/api/computers/steps')).steps,
    enabled: enabled && teamId !== undefined && !auth.gateOpen,
    refetchInterval: COMPUTER_STEPS_REFRESH_MS,
  });
}

export function useComputers(
  teamId: string | undefined,
  enabled: boolean,
  refetchIntervalMs?: number,
) {
  const auth = useAuth();
  return useQuery({
    queryKey: computerQueryKeys(teamId, auth.generation).computers,
    queryFn: async () => (await unwrapRpc(rpcClient.api.computers.$get())).computers,
    enabled: enabled && teamId !== undefined && !auth.gateOpen,
    ...(refetchIntervalMs !== undefined ? { refetchInterval: refetchIntervalMs } : {}),
  });
}

const serverBackupQuery = () => ({
  queryKey: ['server-backup'] as const,
  queryFn: async (): Promise<BackupHealth | null> =>
    backupHealthSchema.safeParse(await api.get<unknown>('/api/server/backup')).data ?? null,
  staleTime: STREAM_KEPT_FRESH_MS,
  refetchInterval: BACKUP_HEALTH_POLL_MS,
});

export const useServerBackup = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...serverBackupQuery(),
    enabled: enabled && !waitingForBootstrap,
  });
};

export const useBackupNotice = (enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...serverBackupQuery(),
    select: (health) => backupNotice(health, Date.now()),
    enabled: enabled && !waitingForBootstrap,
  });
};

export function useBackupMutations() {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ['server-backup'] });
  return {
    runNow: useMutation({
      meta: { action: '立即备份' },
      mutationFn: () => api.post<{ health: BackupHealth }>('/api/server/backup/run'),
      onSuccess: (data) => {
        qc.setQueryData(['server-backup'], data.health);
      },
      onSettled: invalidate,
    }),
    restore: useMutation({
      meta: { action: '恢复备份' },
      mutationFn: (snapshotId: string) =>
        api.post<{ restarting?: boolean }>(
          `/api/server/backup/${encodeURIComponent(snapshotId)}/restore`,
        ),
      onSettled: invalidate,
    }),
    importArchive: useMutation({
      meta: { action: '导入备份' },
      mutationFn: async (input: {
        file: File;
        onProgress?: (percent: number) => void;
      }): Promise<BackupImportResult> => {
        const uploadViaFetch = async (): Promise<BackupImportResult> => {
          const res = await fetchWithSession('/api/server/backup/import', {
            method: 'POST',
            headers: { 'content-type': 'application/gzip' },
            body: input.file,
          });
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          if (!res.ok) {
            throw new ApiError(res.status, body?.error ?? res.statusText);
          }
          return backupImportResultSchema.parse(body);
        };
        if (typeof XMLHttpRequest === 'undefined') {
          return uploadViaFetch();
        }
        const xhrResult = await new Promise<{ status: number; statusText: string; text: string }>(
          (resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', '/api/server/backup/import');
            xhr.withCredentials = true;
            xhr.setRequestHeader('content-type', 'application/gzip');
            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable && event.total > 0) {
                input.onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
              }
            };
            xhr.onload = () =>
              resolve({ status: xhr.status, statusText: xhr.statusText, text: xhr.responseText });
            xhr.onerror = () => reject(new Error('Network error while uploading backup archive.'));
            xhr.send(input.file);
          },
        );
        if (xhrResult.status === 401) {
          return uploadViaFetch();
        }
        const parsedBody = (() => {
          try {
            return JSON.parse(xhrResult.text) as { error?: string } | null;
          } catch {
            return null;
          }
        })();
        if (xhrResult.status < 200 || xhrResult.status >= 300) {
          throw new ApiError(
            xhrResult.status,
            parsedBody?.error ?? (xhrResult.statusText || 'Import failed.'),
          );
        }
        return backupImportResultSchema.parse(parsedBody);
      },
      onSettled: invalidate,
    }),
  };
}

export const serverVersionQuery = () => ({
  queryKey: ['server-version'] as const,
  queryFn: () => unwrapRpc(rpcClient.api.server.version.$get()),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export function useServerVersion(enabled: boolean) {
  return useQuery({
    ...serverVersionQuery(),
    enabled,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useLocalApi(enabled: boolean) {
  return useQuery({
    queryKey: ['local-api'],
    queryFn: () => unwrapRpc(rpcClient.api['local-api'].$get()),
    enabled,
    retry: false,
  });
}

export function useSetLocalApiEnabled() {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '切换本地脚本接口' },
    mutationFn: (enabled: boolean) =>
      unwrapRpc(rpcClient.api['local-api'].$put({ json: { enabled } })),
    onSuccess: (next) => {
      qc.setQueryData(['local-api'], next);
    },
  });
}

export const providersQuery = (teamId: string | undefined) => ({
  queryKey: ['providers', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id'].providers.$get({ param: { id: teamId ?? '' } })),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useProviders = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...providersQuery(teamId),
    structuralSharing: keepNewerProviders,
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export function useSaveProviderOrder(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '保存服务商顺序' },
    mutationFn: (order: string[]) =>
      unwrapRpc(
        rpcClient.api.teams[':id']['provider-order'].$put({
          param: { id: teamId ?? '' },
          json: { order },
        }),
      ),
    onMutate: async (order) => {
      await qc.cancelQueries({ queryKey: ['providers', teamId] });
      const previous = qc.getQueryData<ProvidersEnvelope>(['providers', teamId]);
      qc.setQueryData<ProvidersEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined ? envelope : { ...envelope, order },
      );
      return { previous };
    },
    onError: (_error, _order, context) => {
      qc.setQueryData<ProvidersEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined
          ? envelope
          : { ...envelope, order: context?.previous?.order ?? null },
      );
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['providers', teamId] });
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export const useMemories = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memories', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].memories.$get({
          param: { id: teamId ?? '' },
          query: {},
        }),
      ),
    enabled: enabled && teamId !== undefined,
  });

export const useMemoryCorrections = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-corrections', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].chief['memory-corrections'].$get({
          param: { id: teamId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined,
  });

export const useCurrentMemoryEdit = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-edit', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id']['memory-edits'].current.$get({
          param: { id: teamId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined,
    refetchInterval: (query) => (query.state.data?.status === 'working' ? 1000 : false),
  });

export const useMemoryImportCandidates = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-import-candidates', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id']['memory-imports'].candidates.$get({
          param: { id: teamId ?? '' },
        }),
      ).then((r) => r.candidates),
    enabled: enabled && teamId !== undefined,
    staleTime: 60_000,
  });

export const useChiefMemoryUsage = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['chief-memory-usage', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].chief['memory-usage'].$get({
          param: { id: teamId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined,
  });

export const modelSourcesQuery = (teamId: string | undefined) => ({
  queryKey: ['model-sources', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id']['model-sources'].$get({ param: { id: teamId ?? '' } })),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useModelSources = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...modelSourcesQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export function useUpdateRuntime(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '更新运行时' },
    mutationFn: (runtime: ManagedUpdateRuntime) =>
      unwrapRpc(
        rpcClient.api.teams[':id'].providers.runtimes[':runtime'].update.$post({
          param: { id: teamId ?? '', runtime },
        }),
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export function useCheckRuntimeUpdates(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '检查更新' },
    mutationFn: (input?: { machineId?: string; runtime?: ManagedUpdateRuntime }) =>
      api.post<{ ok: true; machines: string[] }>(
        `/api/teams/${teamId}/providers/runtimes/check-updates`,
        input ?? {},
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export const useCapabilities = (enabled: boolean) =>
  useQuery({
    queryKey: ['capabilities'],
    queryFn: () => unwrapRpc(rpcClient.api.capabilities.$get()),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });

export const useGithubConnection = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['github-connection', teamId],
    queryFn: () =>
      unwrapRpc(rpcClient.api.teams[':id'].github.connection.$get({ param: { id: teamId ?? '' } })),
    enabled: enabled && teamId !== undefined,
  });

export function useGithubRepos(enabled: boolean) {
  const query = useQuery({
    queryKey: ['github-repos'],
    queryFn: () => unwrapRpc(rpcClient.api.github.repos.$get()),
    enabled,
    refetchOnWindowFocus: 'always',
  });
  const refetch = query.refetch;
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void refetch();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [enabled, refetch]);
  return query;
}

export const useFsList = (dir: string | null, enabled: boolean) =>
  useQuery({
    queryKey: ['fs-list', dir],
    queryFn: () => unwrapRpc(rpcClient.api.fs.list.$get({ query: dir === null ? {} : { dir } })),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });

export const useSecrets = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['secrets', teamId],
    queryFn: () =>
      unwrapRpc(rpcClient.api.teams[':id'].secrets.$get({ param: { id: teamId ?? '' } })),
    enabled: enabled && teamId !== undefined,
  });

const REMOTE_POLL_MS = 10_000;
const DEVICES_POLL_MS = 3_000;

export const useRemoteRoutes = (enabled: boolean) =>
  useQuery({
    queryKey: ['remoteRoutes'],
    queryFn: () => unwrapRpc(rpcClient.api.remote.routes.$get()),
    enabled,
    retry: false,
    refetchInterval: REMOTE_POLL_MS,
  });

export const useWebRtcConfig = (enabled: boolean) =>
  useQuery({
    queryKey: ['webrtcConfig'],
    queryFn: () => api.get<WebRtcConfigResponse>('/api/remote/webrtc'),
    enabled,
    retry: false,
    refetchInterval: REMOTE_POLL_MS,
  });

export const useClerkAuthConfig = (enabled: boolean) =>
  useQuery({
    queryKey: ['clerkAuthConfig'],
    queryFn: () => unwrapRpc(rpcClient.api.auth.clerk.config.$get()),
    enabled,
    staleTime: 60_000,
  });

export function useSubmitFeedback() {
  return useMutation({
    meta: { action: '发送反馈' },
    mutationFn: (input: { message: string; route?: string; errorSummary?: string }) =>
      unwrapRpc(rpcClient.api.feedback.$post({ json: input })),
  });
}

export const useRemoteDevices = (enabled: boolean) =>
  useQuery({
    queryKey: ['remoteDevices'],
    queryFn: () => unwrapRpc(rpcClient.api.remote.devices.$get()),
    enabled,
    retry: false,
    refetchInterval: DEVICES_POLL_MS,
  });

const TAILSCALE_READY_POLL_MS = 30_000;
const TAILSCALE_SETUP_POLL_MS = 3_000;

export const useTailscaleAccess = (enabled: boolean) =>
  useQuery({
    queryKey: ['tailscaleAccess'],
    queryFn: () => api.get<TailscaleAccess>('/api/remote/tailscale'),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.state === 'ready' ? TAILSCALE_READY_POLL_MS : TAILSCALE_SETUP_POLL_MS,
  });

export function useEnableTailscaleAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { action: '开启 Tailscale 访问' },
    mutationFn: () => api.post<TailscaleAccess>('/api/remote/tailscale'),
    onSuccess: (access) => queryClient.setQueryData(['tailscaleAccess'], access),
  });
}

export const useTailnetDiscovery = (enabled: boolean) =>
  useQuery({
    queryKey: ['tailnetDiscovery'],
    queryFn: () => unwrapRpc(rpcClient.api.remote.tailnet.peers.$get()),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.jobs.some((job) =>
        ['installing', 'enrolling', 'starting'].includes(job.status),
      )
        ? 2_000
        : false,
  });

export function useTailnetBootstrap() {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['tailnetDiscovery'] });
    void queryClient.invalidateQueries({ queryKey: ['machines'] });
  };
  return {
    start: useMutation({
      meta: { action: '开始安装执行机' },
      mutationFn: (body: TailnetBootstrapStartBody) =>
        unwrapRpc(rpcClient.api.remote.tailnet.jobs.$post({ json: body })),
      onSuccess: invalidate,
    }),
    retry: useMutation({
      meta: { action: '重试安装执行机' },
      mutationFn: ({ id, body }: { id: string; body: TailnetBootstrapRetryBody }) =>
        api.post<RunnerBootstrapJob>(
          `/api/remote/tailnet/jobs/${encodeURIComponent(id)}/retry`,
          body,
        ),
      onSuccess: invalidate,
    }),
    cancel: useMutation({
      meta: { action: '取消安装执行机' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.remote.tailnet.jobs[':id'].cancel.$post({ param: { id } })),
      onSuccess: invalidate,
    }),
  };
}

export function useApproveMachineEnrollment(teamId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { action: '批准电脑接入' },
    mutationFn: (code: string) =>
      unwrapRpc(rpcClient.api.machine.enroll.confirm.$post({ json: { code } })),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['machines', teamId] }),
  });
}

export function useRemoteMutations() {
  const queryClient = useQueryClient();
  return {
    createPairingCode: useMutation({
      meta: { action: '生成配对码' },
      mutationFn: () => unwrapRpc(rpcClient.api.remote.pairing.$post()),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['pairingGrants'] }),
    }),
    revokeDevice: useMutation({
      meta: { action: '移除设备' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.remote.devices[':id'].$delete({ param: { id } })),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['remoteDevices'] }),
    }),
    revokePairingCode: useMutation({
      meta: { action: '作废配对码' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.remote.pairing[':id'].$delete({ param: { id } })),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['pairingGrants'] }),
    }),
    setSignInPassword: useMutation({
      meta: { action: '设置登录密码' },
      mutationFn: (password: string) => api.put<void>(OWNER_PASSWORD_SETTING_PATH, { password }),
      onSuccess: () => queryClient.invalidateQueries({ queryKey: ['ownerPasswordState'] }),
    }),
  };
}

export const useOwnerPasswordState = (enabled: boolean) =>
  useQuery({
    queryKey: ['ownerPasswordState'],
    queryFn: () => api.get<OwnerPasswordState>(OWNER_PASSWORD_SETTING_PATH),
    enabled,
  });

export const usePairingGrants = (enabled: boolean) =>
  useQuery({
    queryKey: ['pairingGrants'],
    queryFn: () => unwrapRpc(rpcClient.api.remote.pairing.$get()),
    enabled,
    refetchInterval: DEVICES_POLL_MS,
  });

const IM_POLL_MS = 5_000;

export const useImConnections = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['imConnections', teamId],
    queryFn: () =>
      unwrapRpc(rpcClient.api.teams[':id'].im.connections.$get({ param: { id: teamId ?? '' } })),
    enabled: enabled && teamId !== undefined,
    refetchInterval: IM_POLL_MS,
  });

export const useImPairingRequests = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['imPairingRequests', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].im['pairing-requests'].$get({ param: { id: teamId ?? '' } }),
      ),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: IM_POLL_MS,
    refetchInterval: IM_POLL_MS,
  });
};

const IM_WECHAT_LOGIN_POLL_MS = 2_000;

export const useImWechatLoginPoll = (
  teamId: string | undefined,
  loginId: string | null,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['imWechatLogin', teamId, loginId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].im.wechat.login[':loginId'].$get({
          param: { id: teamId ?? '', loginId: loginId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined && loginId !== null,
    refetchInterval: IM_WECHAT_LOGIN_POLL_MS,
    retry: false,
  });

export function useImMutations(teamId: string | undefined) {
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['imConnections', teamId] });
    void queryClient.invalidateQueries({ queryKey: ['imPairingRequests', teamId] });
  };
  return {
    connectSlack: useMutation({
      meta: { action: '连接 Slack' },
      mutationFn: (fields: { appToken: string; botToken: string }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].im.slack.$post({
            param: { id: teamId ?? '' },
            json: fields,
          }),
        ),
      onSuccess: invalidate,
    }),
    startWechatLogin: useMutation({
      meta: { action: '开始微信登录' },
      mutationFn: () =>
        unwrapRpc(
          rpcClient.api.teams[':id'].im.wechat.login.$post({ param: { id: teamId ?? '' } }),
        ),
    }),
    deleteConnection: useMutation({
      meta: { action: '移除连接' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].im.connections[':connId'].$delete({
            param: { id: teamId ?? '', connId: id },
          }),
        ),
      onSuccess: invalidate,
    }),
    reconnectConnection: useMutation({
      meta: { action: '重新连接' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].im.connections[':connId'].reconnect.$post({
            param: { id: teamId ?? '', connId: id },
          }),
        ),
      onSuccess: invalidate,
    }),
    decidePairing: useMutation({
      meta: { action: '处理配对请求' },
      mutationFn: ({ id, decision }: { id: string; decision: 'approved' | 'rejected' }) => {
        const req = rpcClient.api.teams[':id'].im['pairing-requests'][':requestId'];
        return unwrapRpc(
          decision === 'approved'
            ? req.approve.$post({ param: { id: teamId ?? '', requestId: id } })
            : req.reject.$post({ param: { id: teamId ?? '', requestId: id } }),
        );
      },
      onSuccess: invalidate,
    }),
  };
}

export const mcpServersQuery = (teamId: string | undefined) => ({
  queryKey: ['mcpServers', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id']['mcp-servers'].$get({ param: { id: teamId ?? '' } })),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useMcpServers = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    ...mcpServersQuery(teamId),
    enabled: enabled && teamId !== undefined,
  });

export const useMcpConnectors = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['mcpConnectors', teamId],
    queryFn: () =>
      unwrapRpc(rpcClient.api.teams[':id']['mcp-connectors'].$get({ param: { id: teamId ?? '' } })),
    enabled: enabled && teamId !== undefined,
  });

export const useGithubConnector = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['githubConnector', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id']['mcp-connectors'].github.$get({ param: { id: teamId ?? '' } }),
      ),
    enabled: enabled && teamId !== undefined,
  });

export const useComposioApps = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['composioApps', teamId],
    queryFn: () => api.get<ComposioApps>(`/api/teams/${teamId}/mcp-connectors/composio`),
    enabled: enabled && teamId !== undefined,
  });

export interface ParsedMcpServerEntry {
  kind: 'http' | 'stdio';
  name: string;
  slug: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  requiredSecrets: string[];
}

export interface ParsedMcpPaste {
  parsed: {
    primary: ParsedMcpServerEntry;
    servers: ParsedMcpServerEntry[];
  };
  probe: unknown;
}

export const skillsQuery = (teamId: string | undefined) => ({
  queryKey: ['skills', teamId] as const,
  queryFn: () => unwrapRpc(rpcClient.api.skills.$get({ query: { teamId } })),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const composerHistoryQuery = (teamId: string | undefined) => ({
  queryKey: ['composer-history', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id']['composer-history'].$get({ param: { id: teamId ?? '' } })),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export const useComposerHistory = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...composerHistoryQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export const useArchivedSkills = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['skills', teamId, 'archived'] as const,
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id']['archived-skills'].$get({ param: { id: teamId ?? '' } }),
      ),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const useSkills = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    ...skillsQuery(teamId),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
  });
};

export const useSkillGithubCandidates = (
  teamId: string | undefined,
  repo: string,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['skillGithubCandidates', teamId, repo],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].skills['github-candidates'].$get({
          param: { id: teamId ?? '' },
          query: { repo },
        }),
      ),
    enabled: enabled && teamId !== undefined && repo.trim() !== '',
    retry: false,
  });

export const useSkillDetail = (
  teamId: string | undefined,
  skillId: string | undefined,
  enabled: boolean,
) =>
  useQuery({
    queryKey: ['skillDetail', teamId, skillId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].skills[':sid'].$get({
          param: { id: teamId ?? '', sid: skillId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined && skillId !== undefined,
    retry: false,
  });

export const useSkillFile = (
  teamId: string | undefined,
  skillId: string | undefined,
  enabled: boolean,
  fileName: string = SKILL_ENTRY_FILE,
) =>
  useQuery({
    queryKey: ['skillFile', teamId, skillId, fileName],
    queryFn: () =>
      api.get<{ fileName: string; content: string }>(
        `/api/teams/${teamId}/skills/${encodeURIComponent(skillId ?? '')}/file?fileName=${encodeURIComponent(fileName)}`,
      ),
    enabled: enabled && teamId !== undefined && skillId !== undefined,
    retry: false,
  });

export const chiefQuery = (teamId: string | undefined, threadId?: string | null) => ({
  queryKey: ['chief', teamId, threadId ?? null] as const,
  queryFn: () =>
    unwrapRpc(
      rpcClient.api.teams[':id'].chief.$get({
        param: { id: teamId ?? '' },
        query: threadId != null && threadId !== '' ? { threadId } : {},
      }),
    ),
  staleTime: STREAM_KEPT_FRESH_MS,
});

export function useChief(teamId: string | undefined, enabled: boolean, threadId?: string | null) {
  const qc = useQueryClient();
  const waitingForBootstrap = useBootstrapWaiting();
  const query = useQuery({
    ...chiefQuery(teamId, threadId),
    enabled: enabled && teamId !== undefined && (threadId != null || !waitingForBootstrap),
  });
  const resumeExpiresInMs = query.data?.context?.resumeExpiresInMs;
  const dataUpdatedAt = query.dataUpdatedAt;
  useEffect(() => {
    if (!enabled || teamId === undefined || resumeExpiresInMs == null) return;
    const timer = window.setTimeout(() => {
      void qc.invalidateQueries({ queryKey: ['chief', teamId, threadId ?? null] });
    }, resumeRefreshDelayMs(resumeExpiresInMs));
    return () => window.clearTimeout(timer);
  }, [enabled, teamId, threadId, resumeExpiresInMs, dataUpdatedAt, qc]);
  return query;
}

export const useChiefThreads = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['chiefThreads', teamId],
    queryFn: () =>
      unwrapRpc(rpcClient.api.teams[':id'].chief.threads.$get({ param: { id: teamId ?? '' } })),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
    refetchInterval: (query) =>
      query.state.data?.some(threadTurnInFlight) ? CHIEF_THREADS_INFLIGHT_POLL_MS : false,
  });
};

export const useChiefThreadById = (
  teamId: string | undefined,
  threadId: string | null | undefined,
) => {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['chiefThread', teamId, threadId ?? null],
    queryFn: async () =>
      (await unwrapRpc(
        rpcClient.api.teams[':id'].chief.threads[':tid'].$get({
          param: { id: teamId ?? '', tid: threadId ?? '' },
        }),
      )) as ChiefThread,
    enabled: teamId !== undefined && threadId != null,
    retry: false,
    placeholderData: () =>
      qc
        .getQueryData<ChiefThread[]>(['chiefThreads', teamId])
        ?.find((thread) => thread.id === threadId),
  });
};

function withThreadUnread(
  data: NotificationsResponse | undefined,
  threadId: string,
  unread: boolean,
): NotificationsResponse {
  const ids = (data?.unreadThreadIds ?? []).filter((id) => id !== threadId);
  return { unreadThreadIds: unread ? [...ids, threadId] : ids };
}

export const useNotifications = (teamId: string | undefined, enabled: boolean) => {
  const waitingForBootstrap = useBootstrapWaiting();
  return useQuery({
    queryKey: ['notifications', teamId],
    queryFn: () =>
      unwrapRpc(rpcClient.api.teams[':id'].notifications.$get({ param: { id: teamId ?? '' } })),
    enabled: enabled && teamId !== undefined && !waitingForBootstrap,
    staleTime: STREAM_KEPT_FRESH_MS,
  });
};

export const useProjectFiles = (projectId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['files', projectId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.projects[':id'].files.$get({
          param: { id: projectId ?? '' },
          query: {},
        }),
      ).catch(() => null),
    enabled: projectId !== undefined && enabled,
    retry: false,
    staleTime: 5 * 60 * 1000,
  });

export function usePatchProject(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '保存项目' },
    mutationFn: (input: { id: string; body: PatchProjectBody }) =>
      unwrapRpc(
        rpcClient.api.projects[':id'].$patch({
          param: { id: input.id },
          json: input.body,
        }),
      ),
    onSuccess: (record) => {
      qc.setQueriesData<ProjectRecord[]>({ queryKey: ['projects', teamId] }, (records) =>
        records?.map((project) => (project.id === record.id ? record : project)),
      );
      invalidateKeys(qc, [
        ['projects', teamId],
        ['todos', teamId],
        ['tasks', teamId],
      ]);
    },
  });
}

async function withoutServerText<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError) error.hideServerText = true;
    throw error;
  }
}

async function stopIfRunning<T>(request: Promise<T>, alreadyStopped: T): Promise<T> {
  try {
    return await withoutServerText(request);
  } catch (error) {
    if (error instanceof ApiError && error.reason === NOTHING_TO_STOP) return alreadyStopped;
    throw error;
  }
}

const SCHEDULES_KEY = ['schedules'] as const;

function writeScheduleRow(qc: QueryClient, record: ScheduleRecord): void {
  qc.setQueryData<ScheduleRecord[]>(SCHEDULES_KEY, (rows) =>
    rows === undefined
      ? rows
      : rows.some((row) => row.id === record.id)
        ? rows.map((row) => (row.id === record.id ? record : row))
        : [...rows, record],
  );
}

function editScheduleRows(
  qc: QueryClient,
  update: (rows: ScheduleRecord[]) => ScheduleRecord[],
): { previous: ScheduleRecord[] } | undefined {
  const previous = qc.getQueryData<ScheduleRecord[]>(SCHEDULES_KEY);
  if (previous === undefined) return undefined;
  qc.setQueryData<ScheduleRecord[]>(SCHEDULES_KEY, update(previous));
  return { previous };
}

export function upsertChiefThread(
  threads: readonly ChiefThread[] | undefined,
  thread: ChiefThread,
): ChiefThread[] {
  const current = threads ?? [];
  return current.some((row) => row.id === thread.id)
    ? current.map((row) =>
        row.id === thread.id
          ? thread.activeRun == null && row.activeRun != null
            ? { ...thread, activeRun: row.activeRun }
            : thread
          : row,
      )
    : [...current, thread];
}

export function useApiMutations(teamId: string | undefined) {
  const qc = useQueryClient();
  const invalidateTodoScope = (todoId?: string) => {
    invalidateKeys(qc, [
      ...(todoId === undefined ? [['todo']] : [['todo', todoId]]),
      ['todos', teamId],
      ['todos', teamId, 'archived'],
      ['tasks', teamId],
      ['chief', teamId],
      ['chiefThreads', teamId],
    ]);
  };
  const invalidateScheduleScope = () => {
    invalidateKeys(qc, [SCHEDULES_KEY, ['todos', teamId], ['tasks', teamId]]);
  };
  const invalidateChiefScope = (threadId?: string | null) => {
    invalidateKeys(qc, [
      ...(threadId == null
        ? []
        : [
            ['messages', threadId],
            ['chiefThread', teamId, threadId],
          ]),
      ['chief', teamId],
      ['chiefThreads', teamId],
      ['tasks', teamId],
      ['todos', teamId],
      ['design'],
    ]);
  };
  const invalidateProviderScope = () => {
    invalidateKeys(qc, [
      ['providers', teamId],
      ['model-sources', teamId],
      ['model-choices'],
      ['model-routing', teamId],
      ['routing-settings', teamId],
      ['chief', teamId],
      ['machines', teamId],
    ]);
  };
  const invalidateGithubScope = () => {
    invalidateKeys(qc, [['github-connection', teamId], ['github-repos'], ['projects', teamId]]);
  };
  const invalidateMcpScope = () => {
    invalidateKeys(qc, [
      ['mcpConnectors', teamId],
      ['githubConnector', teamId],
      ['mcpServers', teamId],
      ['composioApps', teamId],
    ]);
  };
  const invalidateSecretScope = () => {
    invalidateKeys(qc, [
      ['secrets', teamId],
      ['todos', teamId],
      ['tasks', teamId],
      ['chief', teamId],
    ]);
  };
  const invalidateSkillScope = () => {
    invalidateKeys(qc, [
      ['skills', teamId],
      ['skillDetail', teamId],
      ['skillFile', teamId],
    ]);
  };
  const invalidateMemoryScope = () => {
    invalidateKeys(qc, [
      ['memories', teamId],
      ['memory-corrections', teamId],
      ['memory-edit', teamId],
      ['memory-import-candidates', teamId],
      ['chief-memory-usage', teamId],
    ]);
  };
  return {
    patchUser: useMutation({
      meta: { action: '保存个人资料' },
      mutationFn: (body: PatchUserBody) => unwrapRpc(rpcClient.api.user.me.$patch({ json: body })),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ['session'] });
      },
    }),
    createTodo: useMutation({
      meta: { action: '创建任务' },
      mutationFn: (input: {
        projectId: string;
        spec: string;
        machineId?: string | null;
        start?: boolean;
      }) =>
        unwrapRpc(
          rpcClient.api.projects[':id'].todos.$post({
            param: { id: input.projectId },
            json: {
              title: '',
              spec: input.spec,
              ...(input.machineId != null ? { machineId: input.machineId } : {}),
              ...(input.start !== undefined ? { start: input.start } : {}),
            },
          }),
        ),
      onSuccess: (created, input) => {
        if (
          teamId !== undefined &&
          created !== undefined &&
          typeof created.id === 'string' &&
          typeof created.phase === 'string' &&
          typeof created.v === 'number'
        ) {
          const section =
            input.start === true && created.phase === 'todo'
              ? 'working'
              : (created.section ?? (created.phase === 'todo' ? 'up_next' : null));
          applyTodoDoc(qc, teamId, { ...created, section });
        }
        invalidateKeys(qc, [
          ['todos', teamId],
          ['tasks', teamId],
          ['projects', teamId],
          ['chiefThreads', teamId],
        ]);
      },
    }),
    patchTodo: useMutation({
      meta: { action: '保存任务' },
      mutationFn: (input: {
        id: string;
        body: {
          title?: string;
          spec?: string;
          phase?: string;
          orderIndex?: number;
          projectId?: string;
          blockedBy?: string[];
          routeOverride?: RouteOverride | null;
        };
      }) =>
        unwrapRpc(
          rpcClient.api.todos[':id'].$patch({
            param: { id: input.id },
            json: input.body as Parameters<
              (typeof rpcClient.api.todos)[':id']['$patch']
            >[0]['json'],
          }),
        ),
      onMutate: (input) =>
        optimisticTodo(qc, teamId ?? '', input.id, {
          ...(input.body.title === undefined ? {} : { title: input.body.title }),
          ...(input.body.spec === undefined ? {} : { spec: input.body.spec }),
          ...(input.body.projectId === undefined ? {} : { projectId: input.body.projectId }),
          ...(input.body.orderIndex === undefined ? {} : { orderIndex: input.body.orderIndex }),
        }),
      onError: (_error, input, optimistic) => {
        optimistic?.rollback();
        invalidateTodoScope(input.id);
      },
      onSuccess: (_record, input, optimistic) => {
        optimistic?.settle();
        invalidateTodoScope(input.id);
      },
    }),
    stopAndDoneTodo: useMutation({
      meta: { action: '标记完成' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.todos[':id']['stop-and-done'].$post({ param: { id } })),
      onMutate: (id) => {
        const phase = cachedTodo(qc, teamId ?? '', id)?.phase;
        if (phase === undefined || (IN_PROGRESS_PHASES as readonly string[]).includes(phase))
          return undefined;
        return optimisticTodo(qc, teamId ?? '', id, {
          phase: 'done',
          phaseAt: Date.now(),
          section: 'resolved',
        });
      },
      onSuccess: (_result, id, optimistic) => {
        optimistic?.settle();
        invalidateTodoScope(id);
      },
      onError: (_error, id, optimistic) => {
        optimistic?.rollback();
        invalidateTodoScope(id);
      },
    }),
    setTodoArchived: useMutation({
      meta: { action: '归档任务' },
      mutationFn: (input: { id: string; archived: boolean }) =>
        unwrapRpc(
          input.archived
            ? rpcClient.api.todos[':id'].archive.$post({ param: { id: input.id } })
            : rpcClient.api.todos[':id'].unarchive.$post({ param: { id: input.id } }),
        ),
      onMutate: (input) =>
        optimisticTodo(qc, teamId ?? '', input.id, {
          archivedAt: input.archived ? Date.now() : null,
        }),
      onSuccess: (record, input, optimistic) => {
        optimistic?.settle();
        qc.setQueryData(['todo', record.id], record);
        qc.setQueryData<TodoRecord[]>(['todos', teamId], (records) =>
          records?.map((row) => (row.id === record.id ? record : row)),
        );
        invalidateTodoScope(input.id);
      },
      onError: (_error, input, optimistic) => {
        optimistic?.rollback();
        invalidateTodoScope(input.id);
      },
    }),
    deleteTodo: useMutation({
      meta: { action: '删除任务' },
      mutationFn: (id: string) => unwrapRpc(rpcClient.api.todos[':id'].$delete({ param: { id } })),
      onSuccess: (_data, id) => {
        invalidateTodoScope(id);
      },
    }),
    setThreadRead: useMutation({
      meta: { action: '标记已读' },
      mutationFn: (input: { id: string; read: boolean }) => {
        const notif = rpcClient.api.teams[':id'].notifications[':entityId'];
        return unwrapRpc(
          input.read
            ? notif.read.$post({ param: { id: teamId ?? '', entityId: input.id } })
            : notif.unread.$post({ param: { id: teamId ?? '', entityId: input.id } }),
        ).catch((error: unknown) => {
          if (isServerUnreachable(error)) markErrorSurfaced(error);
          throw error;
        });
      },
      onMutate: async (input) => {
        const queryKey = ['notifications', teamId];
        await qc.cancelQueries({ queryKey });
        const wasUnread =
          qc.getQueryData<NotificationsResponse>(queryKey)?.unreadThreadIds.includes(input.id) ??
          false;
        qc.setQueryData<NotificationsResponse>(queryKey, (data) =>
          withThreadUnread(data, input.id, !input.read),
        );
        return { wasUnread };
      },
      onSettled: (_data, error, input, optimistic) => {
        if (error && optimistic)
          qc.setQueryData<NotificationsResponse>(['notifications', teamId], (data) =>
            withThreadUnread(data, input.id, optimistic.wasUnread),
          );
        void qc.invalidateQueries({ queryKey: ['notifications', teamId] });
      },
    }),
    orchestrateTodo: useMutation({
      meta: { action: '交给 Coordinator' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.todos[':id'].orchestrate.$post({ param: { id } })),
      onSuccess: (result, id) => {
        if (teamId !== undefined) {
          const cached = cachedTodo(qc, teamId, id);
          if (cached?.phase === 'todo' && cached.section !== 'working') {
            applyTodoDoc(qc, teamId, { ...cached, section: 'working' });
          }
        }
        invalidateTodoScope(id);
        void qc.invalidateQueries({ queryKey: ['messages', result.thread.id] });
      },
    }),
    quotaResume: useMutation({
      meta: { action: '到点继续' },
      mutationFn: (input: { todoId: string; resume: boolean }) =>
        unwrapRpc(
          rpcClient.api.todos[':id'].resume.$post({
            param: { id: input.todoId },
            json: { resume: input.resume },
          }),
        ),
      onSuccess: (_data, input) => {
        invalidateTodoScope(input.todoId);
      },
      onError: (_error, input) => {
        invalidateTodoScope(input.todoId);
      },
    }),
    createSchedule: useMutation({
      meta: { action: '创建定时任务' },
      mutationFn: (body: CreateScheduleBody) =>
        unwrapRpc(rpcClient.api.schedules.$post({ json: body })),
      onSuccess: (saved) => {
        writeScheduleRow(qc, saved);
        invalidateScheduleScope();
      },
    }),
    updateSchedule: useMutation({
      meta: { action: '保存定时任务' },
      mutationFn: (input: { id: string; body: UpdateScheduleBody }) =>
        unwrapRpc(
          rpcClient.api.schedules[':id'].$put({
            param: { id: input.id },
            json: input.body,
          }),
        ),
      onSuccess: (saved) => {
        writeScheduleRow(qc, saved);
        invalidateScheduleScope();
      },
    }),
    patchSchedule: useMutation({
      meta: { action: '保存定时任务' },
      mutationFn: (input: { id: string; body: PatchScheduleBody }) =>
        unwrapRpc(
          rpcClient.api.schedules[':id'].$patch({
            param: { id: input.id },
            json: input.body,
          }),
        ),
      onMutate: (input) =>
        input.body.enabled
          ? undefined
          : editScheduleRows(qc, (rows) =>
              rows.map((row) =>
                row.id === input.id ? { ...row, enabled: false, nextRunAt: null } : row,
              ),
            ),
      onError: (_error, _input, optimistic) => {
        if (optimistic !== undefined) qc.setQueryData(SCHEDULES_KEY, optimistic.previous);
        invalidateScheduleScope();
      },
      onSuccess: (saved) => {
        writeScheduleRow(qc, saved);
        invalidateScheduleScope();
      },
    }),
    deleteSchedule: useMutation({
      meta: { action: '删除定时任务' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.schedules[':id'].$delete({ param: { id } })),
      onSuccess: (_deleted, id) => {
        editScheduleRows(qc, (rows) => rows.filter((row) => row.id !== id));
        invalidateScheduleScope();
      },
    }),
    runSchedule: useMutation({
      meta: { action: '运行定时任务' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.schedules[':id'].run.$post({ param: { id } }, { init: { body: '{}' } }),
        ),
      onSuccess: invalidateScheduleScope,
      onError: invalidateScheduleScope,
    }),
    patchMachine: useMutation({
      meta: { action: '保存电脑设置' },
      mutationFn: (input: { id: string; body: PatchMachineBody }) =>
        unwrapRpc(
          rpcClient.api.machines[':id'].$patch({
            param: { id: input.id },
            json: input.body,
          }),
        ),
      onMutate: (input) => {
        const previous = qc.getQueryData<MachineRecord[]>(['machines', teamId]);
        const previousTeams = qc.getQueryData<TeamRecord[]>(['teams']);
        qc.setQueryData<MachineRecord[]>(['machines', teamId], (rows) =>
          (rows ?? []).map((m) => {
            if (m.id !== input.id) return m;
            return { ...m, ...input.body };
          }),
        );
        if (input.body.isDefault === true) {
          qc.setQueryData<TeamRecord[]>(['teams'], (teams) =>
            teams?.map((entry, index) =>
              (teamId !== undefined ? entry.id === teamId : index === 0)
                ? { ...entry, defaultMachineId: input.id }
                : entry,
            ),
          );
        }
        return { previous, previousTeams };
      },
      onSuccess: () => {
        invalidateKeys(qc, [
          ['machines', teamId],
          ['routing-settings', teamId],
          ['model-routing', teamId],
          ['teams'],
        ]);
      },
      onError: (_error, _input, context) => {
        qc.setQueryData<MachineRecord[]>(['machines', teamId], context?.previous ?? []);
        if (context?.previousTeams !== undefined) {
          qc.setQueryData<TeamRecord[]>(['teams'], context.previousTeams);
        }
      },
    }),
    deleteMachine: useMutation({
      meta: { action: '移除电脑' },
      mutationFn: (id: string) =>
        unwrapRpc(rpcClient.api.machines[':id'].$delete({ param: { id: encodeURIComponent(id) } })),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ['machines', teamId] });
        void qc.invalidateQueries({ queryKey: ['routing-settings', teamId] });
        void qc.invalidateQueries({ queryKey: ['model-routing', teamId] });
        void qc.invalidateQueries({ queryKey: ['teams'] });
      },
    }),
    createProject: useMutation({
      meta: { action: '创建项目' },
      mutationFn: (body: CreateProjectBody) =>
        unwrapRpc(
          rpcClient.api.projects.$post({ json: { ...body, ...(teamId ? { teamId } : {}) } }),
        ),
      onSuccess: () => {
        invalidateKeys(qc, [
          ['projects', teamId],
          ['chief', teamId],
          ['chiefThreads', teamId],
        ]);
      },
    }),
    patchProject: usePatchProject(teamId),
    pickLocalFolder: useMutation({
      meta: { action: '选择文件夹' },
      mutationFn: () => unwrapRpc(rpcClient.api.fs.pick.$post()),
    }),
    setProjectArchived: useMutation({
      meta: { action: '归档项目' },
      mutationFn: (input: { id: string; archived: boolean }) =>
        unwrapRpc(
          input.archived
            ? rpcClient.api.projects[':id'].archive.$post({ param: { id: input.id } })
            : rpcClient.api.projects[':id'].unarchive.$post({ param: { id: input.id } }),
        ),
      onMutate: async (input) => {
        await qc.cancelQueries({ queryKey: ['projects', teamId] });
        const key = projectsQueryKey(teamId);
        const previous = qc.getQueryData<ProjectRecord[]>(key);
        const archivedAt = input.archived ? Date.now() : null;
        qc.setQueryData<ProjectRecord[]>(key, (records) =>
          records?.map((record) => (record.id === input.id ? { ...record, archivedAt } : record)),
        );
        return { previous };
      },
      onSuccess: (record) => {
        qc.setQueriesData<ProjectRecord[]>({ queryKey: ['projects', teamId] }, (records) =>
          records?.map((row) => (row.id === record.id ? record : row)),
        );
        invalidateKeys(qc, [
          ['projects', teamId],
          ['chief', teamId],
          ['chiefThreads', teamId],
          ['todos', teamId],
          ['tasks', teamId],
        ]);
      },
      onError: (_error, _input, context) => {
        qc.setQueryData(projectsQueryKey(teamId), context?.previous);
      },
    }),
    chiefSend: useMutation({
      meta: { action: '发送消息' },
      mutationFn: (input: {
        threadId: string | null;
        content: string;
        projectId?: string | null;
        clientMessageId?: string;
        designCommentIds?: readonly string[];
        signal?: AbortSignal;
      }) => {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const body = {
          content: input.content,
          ...(input.projectId != null ? { projectId: input.projectId } : {}),
          ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
          ...(timeZone ? { tz: timeZone } : {}),
          ...(input.designCommentIds !== undefined && input.designCommentIds.length > 0
            ? { designCommentIds: input.designCommentIds }
            : {}),
        };
        return input.threadId === null
          ? api.post<{ thread: ChiefThread; message: TranscriptRow }>(
              `/api/teams/${teamId}/chief/threads`,
              body,
              input.signal,
            )
          : api.post<{ thread: ChiefThread; message: TranscriptRow }>(
              `/api/conversations/${input.threadId}/messages`,
              body,
              input.signal,
            );
      },
      onSuccess: (result) => {
        const threadsKey = ['chiefThreads', teamId];
        void qc.cancelQueries({ queryKey: threadsKey });
        qc.setQueryData<ChiefThread[]>(threadsKey, (threads) =>
          upsertChiefThread(threads, result.thread),
        );
        cacheMessage(qc, result.thread.id, result.message);
        invalidateChiefScope(result.thread.id);
      },
    }),
    chiefOpenChannel: useMutation({
      meta: { action: '打开项目频道' },
      mutationFn: (projectId: string) => {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return api.post<ChiefThread>(`/api/teams/${teamId}/chief/channels/${projectId}`, {
          ...(timeZone ? { tz: timeZone } : {}),
        });
      },
      onSuccess: (thread) => {
        void qc.cancelQueries({ queryKey: ['chiefThreads', teamId] });
        qc.setQueryData<ChiefThread[]>(['chiefThreads', teamId], (threads) =>
          upsertChiefThread(threads, thread),
        );
      },
    }),
    chiefRetryGreeting: useMutation({
      meta: { action: '重试问候' },
      mutationFn: (input: { threadId: string; stepId: string }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].chief.threads[':tid']['retry-greeting'][':stepId'].$post(
            {
              param: { id: teamId ?? '', tid: input.threadId, stepId: input.stepId },
            },
            { init: { body: '{}' } },
          ),
        ),
      onSuccess: (thread) => {
        void qc.cancelQueries({ queryKey: ['chiefThreads', teamId] });
        qc.setQueryData<ChiefThread[]>(['chiefThreads', teamId], (threads) =>
          threads?.map((row) => (row.id === thread.id ? thread : row)),
        );
        invalidateChiefScope(thread.id);
      },
      onError: (_error, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefRewind: useMutation({
      meta: { action: '回到这条消息' },
      mutationFn: (input: { threadId: string; messageId: string }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].chief.threads[':tid'].rewind.$post({
            param: { id: teamId ?? '', tid: input.threadId },
            json: { messageId: input.messageId },
          }),
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefWithdraw: useMutation({
      meta: { action: '撤回消息' },
      mutationFn: (input: { threadId: string; messageId: string }) =>
        withoutServerText(
          unwrapRpc(
            rpcClient.api.teams[':id'].chief.threads[':tid'].messages[':mid'].$delete({
              param: { id: teamId ?? '', tid: input.threadId, mid: input.messageId },
            }),
          ),
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
      onError: (_error, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefStop: useMutation({
      meta: { action: '停止回复' },
      mutationFn: (input: { threadId: string; messageId?: string }) =>
        stopIfRunning(
          api.post<{ delegated: boolean }>(
            `/api/teams/${teamId}/chief/threads/${input.threadId}/stop`,
            { messageId: input.messageId },
          ),
          { delegated: false },
        ),
      onSettled: (_data, _error, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefAnswerQuestion: useMutation({
      meta: { action: '提交回答' },
      mutationFn: (input: { threadId: string; requestId: string; answers: AskUserAnswer[] }) =>
        api.post<AskUserQuestionContent>(
          `/api/teams/${teamId}/chief/threads/${input.threadId}/questions/${input.requestId}/answer`,
          { answers: input.answers },
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    chiefCancelQuestion: useMutation({
      meta: { action: '取消问题' },
      mutationFn: (input: { threadId: string; requestId: string }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].chief.threads[':tid'].questions[':requestId'].cancel.$post({
            param: { id: teamId ?? '', tid: input.threadId, requestId: input.requestId },
          }),
        ),
      onSuccess: (_data, input) => {
        invalidateChiefScope(input.threadId);
      },
    }),
    probeProviderModels: useMutation({
      meta: { action: '验证服务商密钥' },
      mutationFn: (body: ProbeProviderModelsRequest) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].providers['probe-models'].$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
    }),
    createProvider: useMutation({
      meta: { action: '添加服务商' },
      mutationFn: (body: CreateProviderBody) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].providers.$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: invalidateProviderScope,
    }),
    startProviderOAuth: useMutation({
      meta: { action: '发起登录' },
      mutationFn: (presetId: string) =>
        api.post<{ authorizationUrl: string }>(
          `/api/teams/${teamId ?? ''}/providers/oauth/${encodeURIComponent(presetId)}/authorize`,
          {},
        ),
    }),
    startXaiDevice: useMutation({
      meta: { action: '登录 xAI' },
      mutationFn: () =>
        api.post<{
          state: string;
          userCode: string;
          verificationUri: string;
          intervalSeconds: number;
          expiresAt: number;
        }>(`/api/teams/${teamId ?? ''}/providers/oauth/xai/device`, {}),
    }),
    pollXaiDevice: useMutation({
      meta: { action: '登录 xAI' },
      mutationFn: (state: string) =>
        api.post<XaiDevicePollResponse>(`/api/teams/${teamId}/providers/oauth/xai/device/poll`, {
          state,
        }),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateProviderScope();
      },
    }),
    startCodexDevice: useMutation({
      meta: { action: '登录 ChatGPT 订阅' },
      mutationFn: () =>
        api.post<{
          state: string;
          userCode: string;
          verificationUri: string;
          intervalSeconds: number;
          expiresAt: number;
        }>(`/api/teams/${teamId ?? ''}/providers/oauth/openai-codex/device`, {}),
    }),
    pollCodexDevice: useMutation({
      meta: { action: '登录 ChatGPT 订阅' },
      mutationFn: (state: string) =>
        api.post<CodexDevicePollResponse>(
          `/api/teams/${teamId}/providers/oauth/openai-codex/device/poll`,
          { state },
        ),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateProviderScope();
      },
    }),
    startGithubOAuth: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: () =>
        unwrapRpc(
          rpcClient.api.teams[':id'].github.oauth.authorize.$post({
            param: { id: teamId ?? '' },
          }),
        ),
    }),
    startGithubConnectionDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: () =>
        unwrapRpc(
          rpcClient.api.teams[':id'].github.connection.device.$post({
            param: { id: teamId ?? '' },
          }),
        ),
    }),
    pollGithubConnectionDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (attemptId: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].github.connection.device[':attempt'].$post({
            param: { id: teamId ?? '', attempt: attemptId },
          }),
        ),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateGithubScope();
      },
    }),
    cancelGithubConnectionDevice: useMutation({
      meta: { action: '取消连接 GitHub' },
      mutationFn: (attemptId: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].github.connection.device[':attempt'].$delete({
            param: { id: teamId ?? '', attempt: attemptId },
          }),
        ),
    }),
    disconnectGithub: useMutation({
      meta: { action: '断开 GitHub' },
      mutationFn: () =>
        unwrapRpc(
          rpcClient.api.teams[':id'].github.connection.$delete({ param: { id: teamId ?? '' } }),
        ),
      onSuccess: invalidateGithubScope,
    }),
    deleteProvider: useMutation({
      meta: { action: '移除服务商' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].providers[':pid'].$delete({
            param: { id: teamId ?? '', pid: id },
          }),
        ),
      onSuccess: invalidateProviderScope,
    }),
    testProvider: useMutation({
      meta: { action: '测试连接' },
      mutationFn: (input: { id: string; model: string }) =>
        api.post<TeamProviderTestResult>(`/api/teams/${teamId}/providers/${input.id}/test`, {
          model: input.model,
        }),
    }),
    upstreamModels: useMutation({
      meta: { action: '读取模型列表' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].providers[':pid']['upstream-models'].$get({
            param: { id: teamId ?? '', pid: id },
          }),
        ),
    }),
    patchProvider: useMutation({
      meta: { action: '保存服务商' },
      mutationFn: (input: { id: string; body: PatchProviderBody }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].providers[':pid'].$patch({
            param: { id: teamId ?? '', pid: input.id },
            json: input.body,
          }),
        ),
      onSuccess: (record) => {
        qc.setQueryData<ProvidersEnvelope>(['providers', teamId], (envelope) =>
          envelope === undefined
            ? envelope
            : {
                ...envelope,
                providers: envelope.providers.map((provider) =>
                  provider.id === record.id ? keepNewerProvider(provider, record) : provider,
                ),
              },
        );
        invalidateProviderScope();
      },
    }),
    createMcpConnector: useMutation({
      meta: { action: '添加连接器' },
      mutationFn: (body: CreateMcpConnectorBody) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'].$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: invalidateMcpScope,
    }),
    patchMcpConnector: useMutation({
      meta: { action: '保存连接器' },
      mutationFn: (input: { id: string; body: PatchMcpConnectorBody }) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'][':cid'].$patch({
            param: { id: teamId ?? '', cid: input.id },
            json: input.body,
          }),
        ),
      onSuccess: invalidateMcpScope,
    }),
    startMcpConnectorOAuth: useMutation({
      meta: { action: '发起连接器登录' },
      mutationFn: (body: StartMcpConnectorOAuthBody) =>
        api.post<{ authorizationUrl: string }>(
          `/api/teams/${teamId}/mcp-connectors/oauth/start`,
          body,
        ),
    }),
    startMcpConnectorOAuthRelay: useMutation({
      meta: { action: '发起远程连接器登录' },
      mutationFn: (body: StartMcpConnectorOAuthBody) =>
        api.post<McpOAuthRelayStartResponse>(
          `/api/teams/${teamId}/mcp-connectors/oauth/relay/start`,
          body,
        ),
    }),
    completeMcpConnectorOAuthRelay: useMutation({
      meta: { action: '完成远程连接器登录' },
      mutationFn: (body: McpOAuthRelayCompleteBody) =>
        api.post<McpOAuthRelayResult>(
          `/api/teams/${teamId}/mcp-connectors/oauth/relay/complete`,
          body,
        ),
      onSuccess: (result) => {
        if (result.status === 'connected') invalidateMcpScope();
      },
    }),
    cancelMcpConnectorOAuthRelay: useMutation({
      meta: { action: '取消远程连接器登录' },
      mutationFn: (body: McpOAuthRelayCancelBody) =>
        api.post<void>(`/api/teams/${teamId}/mcp-connectors/oauth/relay/cancel`, body),
    }),
    bindGithubConnector: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (connectorId: string | undefined) =>
        api.post<McpConnectorRecord>(
          `/api/teams/${teamId}/mcp-connectors/github/bind`,
          connectorId === undefined ? {} : { connectorId },
        ),
      onSuccess: invalidateMcpScope,
    }),
    startGithubDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (connectorId: string | undefined) =>
        api.post<GithubConnectorDeviceStart>(
          `/api/teams/${teamId}/mcp-connectors/github/device`,
          connectorId === undefined ? {} : { connectorId },
        ),
    }),
    pollGithubDevice: useMutation({
      meta: { action: '连接 GitHub' },
      mutationFn: (attemptId: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'].github.device[':attempt'].$post({
            param: { id: teamId ?? '', attempt: attemptId },
          }),
        ),
      onSuccess: (result) => {
        if (result.status === 'complete') invalidateMcpScope();
      },
    }),
    cancelGithubDevice: useMutation({
      meta: { action: '取消连接 GitHub' },
      mutationFn: (attemptId: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'].github.device[':attempt'].$delete({
            param: { id: teamId ?? '', attempt: attemptId },
          }),
        ),
    }),
    githubInstallations: useMutation({
      meta: { action: '检查 GitHub 仓库授权' },
      mutationFn: (connectorId: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'][':cid'].github.installations.$post({
            param: { id: teamId ?? '', cid: connectorId },
          }),
        ),
    }),
    checkMcpConnector: useMutation({
      meta: { action: '检查连接器' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'][':cid'].check.$post({
            param: { id: teamId ?? '', cid: id },
          }),
        ),
      onSuccess: invalidateMcpScope,
    }),
    deleteMcpConnector: useMutation({
      meta: { action: '移除连接器' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['mcp-connectors'][':cid'].$delete({
            param: { id: teamId ?? '', cid: id },
          }),
        ),
      onSuccess: invalidateMcpScope,
    }),
    saveComposioKey: useMutation({
      meta: { action: '保存 Composio 密钥' },
      mutationFn: (body: ComposioKeyBody) =>
        api.put<ComposioConfigured>(`/api/teams/${teamId}/mcp-connectors/composio/key`, body),
      onSuccess: invalidateMcpScope,
    }),
    deleteComposioKey: useMutation({
      meta: { action: '移除 Composio 密钥' },
      mutationFn: () =>
        api.del<ComposioConfigured>(`/api/teams/${teamId}/mcp-connectors/composio/key`),
      onSuccess: invalidateMcpScope,
    }),
    connectComposioApp: useMutation({
      meta: { action: '连接 Composio 应用' },
      mutationFn: (body: ComposioConnectBody) =>
        api.post<ComposioAuthorizeResponse>(
          `/api/teams/${teamId}/mcp-connectors/composio/connect`,
          body,
        ),
      onSuccess: invalidateMcpScope,
    }),
    parseMcpPaste: useMutation({
      meta: { action: '解析粘贴配置' },
      mutationFn: (text: string) =>
        api.post<ParsedMcpPaste>(`/api/teams/${teamId}/mcp-servers/parse-paste`, {
          input: text,
          probe: false,
        }),
    }),
    createSecret: useMutation({
      meta: { action: '保存密钥' },
      mutationFn: (body: SetSecretBody) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].secrets.$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: invalidateSecretScope,
    }),
    updateSecret: useMutation({
      meta: { action: '保存密钥' },
      mutationFn: (input: {
        id: string;
        body: {
          name?: string;
          description?: string | null;
          value?: string;
          kind?: 'secret';
        };
      }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].secrets[':sid'].$patch({
            param: { id: teamId ?? '', sid: input.id },
            json: input.body,
          }),
        ),
      onSuccess: invalidateSecretScope,
    }),
    deleteSecret: useMutation({
      meta: { action: '删除密钥' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].secrets[':sid'].$delete({
            param: { id: teamId ?? '', sid: id },
          }),
        ),
      onSuccess: invalidateSecretScope,
    }),
    answerSecretRequest: useMutation({
      meta: { action: '提交密钥' },
      mutationFn: (body: SecretRequestAnswer) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['secret-requests'].$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: invalidateSecretScope,
    }),
    createSkill: useMutation({
      meta: { action: '创建技能' },
      mutationFn: (body: CreateSkillBody) =>
        unwrapRpc(
          rpcClient.api.skills.$post({
            query: { teamId },
            json: body,
          }),
        ),
      onSuccess: invalidateSkillScope,
    }),
    updateSkill: useMutation({
      meta: { action: '保存技能' },
      mutationFn: (input: { id: string; body: UpdateSkillBody }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].skills[':sid'].$put({
            param: { id: teamId ?? '', sid: input.id },
            json: input.body,
          }),
        ),
      onSuccess: invalidateSkillScope,
    }),
    lockSkill: useMutation({
      meta: { action: '锁定技能' },
      mutationFn: (input: { id: string; locked: boolean }) =>
        api.put<{ id: string; locked: boolean }>(
          `/api/teams/${teamId}/skills/${encodeURIComponent(input.id)}/lock`,
          { locked: input.locked },
        ),
      onMutate: async (input: { id: string; locked: boolean }) => {
        await qc.cancelQueries({ queryKey: ['skills'] });
        const previous = qc.getQueryData<SkillRecord[]>(['skills', teamId]);
        qc.setQueryData<SkillRecord[]>(['skills', teamId], (rows) =>
          rows?.map((row) =>
            row.id === input.id && row.lifecycle !== undefined
              ? { ...row, lifecycle: { ...row.lifecycle, locked: input.locked } }
              : row,
          ),
        );
        return { previous };
      },
      onError: (_error, _input, context) => {
        if (context?.previous !== undefined) {
          qc.setQueryData<SkillRecord[]>(['skills', teamId], context.previous);
        }
      },
      onSettled: () => {
        void qc.invalidateQueries({ queryKey: ['skills'] });
      },
    }),
    restoreSkill: useMutation({
      meta: { action: '恢复技能' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['archived-skills'][':sid'].restore.$post({
            param: { id: teamId ?? '', sid: id },
          }),
        ),
      onMutate: async (id: string) => {
        await qc.cancelQueries({ queryKey: ['skills', teamId, 'archived'] });
        const previous = qc.getQueryData<ArchivedSkill[]>(['skills', teamId, 'archived']);
        qc.setQueryData<ArchivedSkill[]>(['skills', teamId, 'archived'], (rows) =>
          rows?.filter((row) => row.id !== id),
        );
        return { previous };
      },
      onError: (_error, _id, context) => {
        if (context?.previous !== undefined) {
          qc.setQueryData<ArchivedSkill[]>(['skills', teamId, 'archived'], context.previous);
        }
      },
      onSettled: () => {
        void qc.invalidateQueries({ queryKey: ['skills'] });
      },
    }),
    deleteSkill: useMutation({
      meta: { action: '删除技能' },
      mutationFn: (id: string) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].skills[':sid'].$delete({
            param: { id: teamId ?? '', sid: id },
          }),
        ),
      onMutate: async (id: string) => {
        await qc.cancelQueries({ queryKey: ['skills'] });
        const previous = qc.getQueryData<SkillRecord[]>(['skills', teamId]);
        qc.setQueryData<SkillRecord[]>(['skills', teamId], (rows) =>
          rows?.filter((row) => row.id !== id),
        );
        return { previous };
      },
      onError: (error, _id, context) => {
        if (error instanceof ApiError && error.status === 404) return;
        if (context?.previous !== undefined) {
          qc.setQueryData<SkillRecord[]>(['skills', teamId], context.previous);
        }
      },
      onSettled: () => {
        void qc.invalidateQueries({ queryKey: ['skills'] });
      },
    }),
    refreshSkill: useMutation({
      meta: { action: '更新技能' },
      mutationFn: (input: { id: string; replaceModified: boolean }) =>
        api.post<SkillRecord>(
          `/api/teams/${teamId}/skills/${encodeURIComponent(input.id)}/refresh`,
          input.replaceModified ? { replaceModified: true } : {},
        ),
      onSuccess: invalidateSkillScope,
    }),
    checkSkillUpdates: useMutation({
      meta: { action: '检查技能更新' },
      mutationFn: () =>
        unwrapRpc(
          rpcClient.api.teams[':id'].skills['check-updates'].$post({
            param: { id: teamId ?? '' },
          }),
        ),
      onSuccess: (rows) => {
        qc.setQueryData<SkillRecord[]>(['skills', teamId], rows);
        void qc.invalidateQueries({ queryKey: ['skillDetail', teamId] });
      },
      onError: markErrorSurfaced,
    }),
    importSkill: useMutation({
      meta: { action: '导入技能' },
      mutationFn: (body: ImportSkillBody) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].skills.import.$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: invalidateSkillScope,
    }),
    deleteMemory: useMutation({
      meta: { action: '删除记忆' },
      mutationFn: (input: { memoryId: string }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].memories[':mid'].$delete({
            param: { id: teamId ?? '', mid: input.memoryId },
          }),
        ),
      onSuccess: (_data, input) => {
        qc.setQueryData<MemoryRecord[]>(['memories', teamId], (records) =>
          records?.filter((record) => record.id !== input.memoryId),
        );
        invalidateMemoryScope();
      },
    }),
    updateMemory: useMutation({
      meta: { action: '保存记忆' },
      mutationFn: (input: { memoryId: string; body: PatchMemoryBody }) =>
        unwrapRpc(
          rpcClient.api.teams[':id'].memories[':mid'].$patch({
            param: { id: teamId ?? '', mid: input.memoryId },
            json: input.body,
          }),
        ),
      onSuccess: (record, input) => {
        qc.setQueryData<MemoryRecord[]>(['memories', teamId], (records) =>
          records?.map((existing) => (existing.id === input.memoryId ? record : existing)),
        );
        invalidateMemoryScope();
      },
    }),
    submitMemoryEdit: useMutation({
      meta: { action: '提交记忆修改' },
      mutationFn: (body: MemoryEditBody) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['memory-edits'].$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: (record) => {
        qc.setQueryData<MemoryEditRecord | null>(['memory-edit', teamId], record);
        invalidateMemoryScope();
      },
    }),
    stopMemoryEdit: useMutation({
      meta: { action: '停止记忆修改' },
      mutationFn: (input: { editId: string; attempt?: number }) =>
        stopIfRunning<MemoryEditRecord | null>(
          unwrapRpc(
            rpcClient.api.teams[':id']['memory-edits'][':eid'].stop.$post({
              param: { id: teamId ?? '', eid: input.editId },
              json: input.attempt === undefined ? {} : { attempt: input.attempt },
            }),
          ),
          null,
        ),
      onSuccess: (record) => {
        if (record !== null)
          qc.setQueryData<MemoryEditRecord | null>(['memory-edit', teamId], record);
        invalidateMemoryScope();
      },
    }),
    importMemoryFile: useMutation({
      meta: { action: '导入记忆文件' },
      mutationFn: (body: MemoryImportBody) =>
        unwrapRpc(
          rpcClient.api.teams[':id']['memory-imports'].$post({
            param: { id: teamId ?? '' },
            json: body,
          }),
        ),
      onSuccess: (_data, body) => {
        qc.setQueryData<MemoryImportCandidate[]>(
          ['memory-import-candidates', teamId],
          (candidates) =>
            candidates?.map((c) =>
              c.projectId === body.projectId && c.file === body.file ? { ...c, imported: true } : c,
            ),
        );
        invalidateMemoryScope();
      },
    }),
  };
}

export type ApiMutations = ReturnType<typeof useApiMutations>;

export type DesignPagesResponse = {
  pages: DesignPageRecord[];
  shareOrigin: string | null;
};

const designKey = (todoId: string) => ['design', todoId] as const;

export const designPagesQuery = (todoId: string) => ({
  queryKey: designKey(todoId),
  queryFn: () => api.get<DesignPagesResponse>(`/api/todos/${encodeURIComponent(todoId)}/design`),
});

export const designVersionsQuery = (todoId: string, fileName: string | null) => ({
  queryKey: [...designKey(todoId), 'versions', fileName],
  queryFn: () =>
    api.get<DesignVersionRecord[]>(
      `/api/todos/${encodeURIComponent(todoId)}/design/${encodeURIComponent(fileName ?? '')}/versions`,
    ),
});

export const artifactOfQuery = (attachmentId: string) => ({
  queryKey: ['artifact-of', attachmentId] as const,
  queryFn: async (): Promise<ArtifactOfAttachment | null> => {
    try {
      return await api.get<ArtifactOfAttachment>(
        `/api/attachments/${encodeURIComponent(attachmentId)}/artifact`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  staleTime: 30_000,
});

export const useArtifactOf = (attachmentId: string, enabled: boolean) =>
  useQuery({ ...artifactOfQuery(attachmentId), enabled });

export const useDesignPages = (todoId: string, enabled: boolean) =>
  useQuery({ ...designPagesQuery(todoId), enabled });

export const useDesignVersions = (todoId: string, fileName: string | null, enabled: boolean) =>
  useQuery({ ...designVersionsQuery(todoId, fileName), enabled: enabled && fileName !== null });

export const useDesignPageHtml = (versionId: string | null) =>
  useQuery({
    queryKey: ['design-page', versionId],
    enabled: versionId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async () => {
      const res = await fetchWithSession(
        `/api/design/versions/${encodeURIComponent(versionId ?? '')}/page`,
      );
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      return res.text();
    },
  });
