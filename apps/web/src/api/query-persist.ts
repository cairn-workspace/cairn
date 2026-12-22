import {
  type DehydratedState,
  dehydrate,
  hydrate,
  type Query,
  type QueryClient,
} from '@tanstack/react-query';
import { safeLocalStorage } from '../safe-storage.js';
import { entryScriptOf } from '../stale-build-reload.js';

export const QUERY_CACHE_STORAGE_KEY = 'cairn.query-cache.v1';
export const PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_PERSISTED_MESSAGE_THREADS = 6;
const DEFAULT_THROTTLE_MS = 2_500;
const RESAVE_INTERVAL_MS = 60_000;
const UNCHANGED_RESAVE_MS = PERSIST_MAX_AGE_MS / 4;

const PERSISTABLE_QUERY_ROOTS = new Set([
  'session',
  'instance',
  'projects',
  'todos',
  'tasks',
  'todo',
  'build',
  'steps',
  'plans',
  'messages',
  'chief',
  'chiefThreads',
  'chiefThread',
  'skills',
  'usage-daily',
  'usage-conversations',
  'routing-settings',
  'model-sources',
  'model-routing',
  'top-models',
  'imPairingRequests',
  'capabilities',
  'providers',
  'notifications',
  'prs',
]);

interface PersistedQueryEnvelope {
  version: 1;
  buster: string;
  userId: string | null;
  savedAt: number;
  state: DehydratedState;
}

export interface PersistOptions {
  buster: string;
  storage?: Storage | null;
  now?: number;
  maxAgeMs?: number;
}

export interface PersistSubscribeOptions extends PersistOptions {
  throttleMs?: number;
}

function queryRootOf(queryKey: readonly unknown[]): string {
  return String(queryKey[0] ?? '');
}

function resolveStorage(storage?: Storage | null): Storage | null {
  return storage === undefined ? safeLocalStorage() : storage;
}

function currentUserIdOf(queryClient: QueryClient): string | null {
  const id = queryClient.getQueryData<{ id?: unknown }>(['session'])?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function topMessageThreadIds(queryClient: QueryClient): Set<string> {
  const recent = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['messages'] })
    .filter((query) => query.state.status === 'success')
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    .slice(0, MAX_PERSISTED_MESSAGE_THREADS);
  return new Set(recent.map((query) => JSON.stringify(query.queryKey)));
}

function sanitizePersistedMessagesPage(page: unknown): unknown {
  if (page === null || typeof page !== 'object' || Array.isArray(page)) return page;
  const record = page as Record<string, unknown>;
  if (record.queuedMessages === undefined && record.activeRun === undefined) {
    return page;
  }
  return {
    ...record,
    ...(record.queuedMessages !== undefined ? { queuedMessages: [] } : {}),
    ...(record.activeRun !== undefined ? { activeRun: null } : {}),
  };
}

function trimMessagePagesState(state: DehydratedState): DehydratedState {
  return {
    ...state,
    queries: state.queries.map((query) => {
      if (queryRootOf(query.queryKey) !== 'messages') return query;
      const data = query.state.data as { pages?: unknown[]; pageParams?: unknown[] } | undefined;
      if (data === undefined || !Array.isArray(data.pages) || data.pages.length === 0) {
        return query;
      }
      return {
        ...query,
        state: {
          ...query.state,
          data: {
            pages: [sanitizePersistedMessagesPage(data.pages[0])],
            pageParams: Array.isArray(data.pageParams) ? data.pageParams.slice(0, 1) : [null],
          },
        },
      };
    }),
  };
}

function buildDehydratedState(
  queryClient: QueryClient,
  now: number,
  maxAgeMs: number,
  includeMessages: boolean,
): DehydratedState {
  const allowedMessageKeys = includeMessages ? topMessageThreadIds(queryClient) : null;
  const shouldDehydrateQuery = (query: Query) => {
    if (query.state.status !== 'success') return false;
    if (query.state.data === undefined) return false;
    const updatedAt = query.state.dataUpdatedAt;
    if (typeof updatedAt === 'number' && updatedAt > 0 && now - updatedAt > maxAgeMs) {
      return false;
    }
    const root = queryRootOf(query.queryKey);
    if (!PERSISTABLE_QUERY_ROOTS.has(root)) return false;
    if (root === 'messages') {
      return allowedMessageKeys?.has(JSON.stringify(query.queryKey)) ?? false;
    }
    return true;
  };
  const state = dehydrate(queryClient, {
    shouldDehydrateQuery,
    shouldDehydrateMutation: () => false,
  });
  return includeMessages ? trimMessagePagesState(state) : state;
}

function persistableAnswers(queryClient: QueryClient): Map<string, unknown> {
  const answers = new Map<string, unknown>();
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.state.status !== 'success') continue;
    if (!PERSISTABLE_QUERY_ROOTS.has(queryRootOf(query.queryKey))) continue;
    answers.set(query.queryHash, query.state.data);
  }
  return answers;
}

function sameAnswers(a: Map<string, unknown>, b: Map<string, unknown>): boolean {
  if (a.size !== b.size) return false;
  for (const [hash, data] of a) {
    if (!b.has(hash) || b.get(hash) !== data) return false;
  }
  return true;
}

function safeRemoveItem(storage: Storage | null | undefined): void {
  if (typeof storage?.removeItem !== 'function') return;
  try {
    storage.removeItem(QUERY_CACHE_STORAGE_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

function readEnvelope(
  storage: Storage,
  buster: string,
  now: number,
  maxAgeMs: number,
): PersistedQueryEnvelope | null {
  let raw: string | null = null;
  try {
    raw = storage.getItem(QUERY_CACHE_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null || raw === '') return null;

  try {
    const parsed = JSON.parse(raw) as Partial<PersistedQueryEnvelope> | null;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      parsed.buster !== buster ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt) ||
      now - parsed.savedAt > maxAgeMs ||
      parsed.savedAt > now + 60_000 ||
      parsed.state == null ||
      typeof parsed.state !== 'object' ||
      !Array.isArray(parsed.state.queries)
    ) {
      safeRemoveItem(storage);
      return null;
    }
    return {
      version: 1,
      buster: parsed.buster,
      userId: typeof parsed.userId === 'string' && parsed.userId.length > 0 ? parsed.userId : null,
      savedAt: parsed.savedAt,
      state: parsed.state as DehydratedState,
    };
  } catch {
    safeRemoveItem(storage);
    return null;
  }
}

let activePersistedClient: QueryClient | null = null;

export function currentBuildBuster(): string {
  if (typeof document === 'undefined' || document.documentElement == null) return 'dev';
  return entryScriptOf(document.documentElement.outerHTML) ?? 'dev';
}

export function clearUserScopedQueries(queryClient: QueryClient): void {
  queryClient.removeQueries({
    predicate: (query) => queryRootOf(query.queryKey) !== 'session',
  });
}

export function clearPersistedQueryCache(
  queryClient: QueryClient | undefined = activePersistedClient ?? undefined,
  storage?: Storage | null,
): void {
  const target = resolveStorage(storage);
  if (target != null) safeRemoveItem(target);
  if (queryClient !== undefined) queryClient.clear();
}

export function persistQueryClientNow(
  queryClient: QueryClient,
  { buster, storage, now = Date.now(), maxAgeMs = PERSIST_MAX_AGE_MS }: PersistOptions,
): boolean {
  const target = resolveStorage(storage);
  if (target === null) return false;

  const userId = currentUserIdOf(queryClient);
  const writeEnvelope = (includeMessages: boolean): boolean => {
    const state = buildDehydratedState(queryClient, now, maxAgeMs, includeMessages);
    if (state.queries.length === 0) return true;
    const envelope: PersistedQueryEnvelope = {
      version: 1,
      buster,
      userId,
      savedAt: now,
      state,
    };
    target.setItem(QUERY_CACHE_STORAGE_KEY, JSON.stringify(envelope));
    return true;
  };

  try {
    return writeEnvelope(true);
  } catch {
    try {
      return writeEnvelope(false);
    } catch {
      return false;
    }
  }
}

export function hydratePersistedQueryClient(
  queryClient: QueryClient,
  { buster, storage, now = Date.now(), maxAgeMs = PERSIST_MAX_AGE_MS }: PersistOptions,
): boolean {
  const target = resolveStorage(storage);
  if (target === null) return false;

  const envelope = readEnvelope(target, buster, now, maxAgeMs);
  if (envelope === null) return false;

  try {
    hydrate(queryClient, envelope.state);
    queryClient.invalidateQueries({ refetchType: 'none' });
    return true;
  } catch {
    safeRemoveItem(target);
    return false;
  }
}

export function installQueryCachePersistence(
  queryClient: QueryClient,
  {
    buster,
    storage,
    now,
    maxAgeMs = PERSIST_MAX_AGE_MS,
    throttleMs = DEFAULT_THROTTLE_MS,
  }: PersistSubscribeOptions,
): () => void {
  const target = resolveStorage(storage);
  activePersistedClient = queryClient;
  const initialNow = now ?? Date.now();
  const initialEnvelope =
    target === null ? null : readEnvelope(target, buster, initialNow, maxAgeMs);
  let activeUserId: string | null = initialEnvelope?.userId ?? currentUserIdOf(queryClient);
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelIdle: (() => void) | null = null;
  let stopped = false;
  let saved: { answers: Map<string, unknown>; at: number } | null = null;

  const cancelScheduled = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (cancelIdle !== null) {
      cancelIdle();
      cancelIdle = null;
    }
  };

  const flush = () => {
    if (stopped) return;
    cancelScheduled();
    if (!dirty) return;
    dirty = false;
    const at = now ?? Date.now();
    const answers = persistableAnswers(queryClient);
    if (
      saved !== null &&
      at - saved.at < UNCHANGED_RESAVE_MS &&
      sameAnswers(saved.answers, answers)
    ) {
      return;
    }
    if (persistQueryClientNow(queryClient, { buster, storage: target, now: at, maxAgeMs })) {
      saved = { answers, at };
    }
  };

  const scheduleIdleFlush = () => {
    if (stopped || cancelIdle !== null) return;
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(
        () => {
          cancelIdle = null;
          flush();
        },
        { timeout: 1_000 },
      );
      cancelIdle = () => {
        if (typeof window.cancelIdleCallback === 'function') {
          window.cancelIdleCallback(id);
        }
      };
      return;
    }
    const id = setTimeout(() => {
      cancelIdle = null;
      flush();
    }, 0);
    cancelIdle = () => {
      clearTimeout(id);
    };
  };

  const scheduleFlush = () => {
    if (stopped) return;
    dirty = true;
    if (throttleMs <= 0) {
      flush();
      return;
    }
    if (timer !== null || cancelIdle !== null) return;
    timer = setTimeout(
      () => {
        timer = null;
        if (dirty) scheduleIdleFlush();
      },
      saved === null ? throttleMs : Math.max(throttleMs, RESAVE_INTERVAL_MS),
    );
  };

  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    const query = event?.query;
    if (query === undefined) return;
    const root = queryRootOf(query.queryKey);

    if (root === 'session' && query.state.status === 'success') {
      const nextUserId = currentUserIdOf(queryClient);
      if (activeUserId !== null && nextUserId !== null && activeUserId !== nextUserId) {
        activeUserId = nextUserId;
        clearUserScopedQueries(queryClient);
        dirty = true;
        flush();
        return;
      }
      if (activeUserId === null && nextUserId !== null) activeUserId = nextUserId;
    }

    if (!PERSISTABLE_QUERY_ROOTS.has(root)) return;
    const actionType = event.type === 'updated' ? event.action?.type : event.type;
    if (actionType === 'success' || actionType === 'removed') {
      scheduleFlush();
    }
  });

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      flush();
    }
  };
  const hasWindowListeners =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const hasDocListeners =
    typeof document !== 'undefined' && typeof document.addEventListener === 'function';

  if (hasWindowListeners) window.addEventListener('pagehide', flush);
  if (hasDocListeners) document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    stopped = true;
    if (activePersistedClient === queryClient) activePersistedClient = null;
    cancelScheduled();
    unsubscribeCache();
    if (hasWindowListeners) window.removeEventListener('pagehide', flush);
    if (hasDocListeners) document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
