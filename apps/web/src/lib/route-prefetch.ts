import type { ChiefThread } from '@cairn/shared';
import type { QueryClient } from '@tanstack/react-query';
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
import { routingSettingsQuery } from '../api/routing-settings.js';
import { conversationUsageQuery, dailyUsageQuery } from '../api/usage-daily.js';
import { warmAllRetryableLazy } from '../components/subtree-error-boundary.js';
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

export function prefetchSettingsShell(qc?: QueryClient, teamId?: string): void {
  warmupChunk('settings-shell', () =>
    import('../settings/settings-page.js').then(() => warmAllRetryableLazy()),
  );
  prefetchSettingsSection(storedSettingsSection(), qc, teamId);
  for (const section of [
    'account',
    'routing',
    'machines',
    'mcp',
    'skills',
    'secrets',
    'im',
    'remote',
    'backup',
  ]) {
    prefetchSettingsSection(section);
  }
  void warmAllRetryableLazy();
  if (qc !== undefined && teamId !== undefined) {
    void qc.prefetchQuery(routingSettingsQuery(teamId));
    void qc.prefetchQuery(modelSourcesQuery(teamId));
  }
}

export function prefetchSettingsSection(section: string, qc?: QueryClient, teamId?: string): void {
  switch (section) {
    case 'account':
      warmupChunk('settings-account', () => import('../routes/account-page.js'));
      if (qc !== undefined) {
        void qc.prefetchQuery(sessionQuery());
        void qc.prefetchQuery(serverVersionQuery());
      }
      return;
    case 'routing':
      warmupChunk('settings-routing', () => import('../resources/model-routing-page.js'));
      if (qc !== undefined && teamId !== undefined) {
        void qc.prefetchQuery(routingSettingsQuery(teamId));
        void qc.prefetchQuery(modelSourcesQuery(teamId));
        void qc.prefetchQuery(providersQuery(teamId));
      }
      return;
    case 'machines':
      warmupChunk('settings-machines', () => import('../resources/machines-page.js'));
      if (qc !== undefined && teamId !== undefined) void qc.prefetchQuery(machinesQuery(teamId));
      return;
    case 'skills':
      warmupChunk('settings-skills', () => import('../resources/skills-page.js'));
      if (qc !== undefined && teamId !== undefined) void qc.prefetchQuery(skillsQuery(teamId));
      return;
    case 'mcp':
      warmupChunk('settings-mcp', () => import('../resources/mcp-servers-page.js'));
      if (qc !== undefined && teamId !== undefined) void qc.prefetchQuery(mcpServersQuery(teamId));
      return;
    case 'secrets':
      warmupChunk('settings-secrets', () => import('../resources/secrets-page.js'));
      return;
    case 'remote':
      warmupChunk('settings-remote', () => import('../routes/remote-access-page.js'));
      return;
    case 'im':
      warmupChunk('settings-im', () => import('../routes/im-page.js'));
      return;
    case 'backup':
      warmupChunk('settings-backup', () => import('../routes/backup-page.js'));
      return;
    default:
      return;
  }
}

export function prefetchUsageRoute(qc?: QueryClient, teamId?: string): void {
  warmupChunk('route-usage', () => import('../routes/usage-page.js'));
  if (qc !== undefined && teamId !== undefined) {
    const tz = resolveTimeZone();
    void qc.prefetchQuery(dailyUsageQuery(teamId, USAGE_FETCH_DAYS, tz));
    void qc.prefetchQuery(conversationUsageQuery(teamId));
  }
}

export function prefetchNewProjectRoute(): void {
  warmupChunk('route-project-new', () => import('../pages/project-new-page.js'));
}

export function prefetchProjectSettingsRoute(qc?: QueryClient, teamId?: string): void {
  warmupChunk('route-project-settings', () => import('../pages/project-settings-page.js'));
  if (qc !== undefined && teamId !== undefined) {
    void qc.prefetchQuery(routingSettingsQuery(teamId));
  }
}

export function prefetchRunTraceRoute(): void {
  warmupChunk('route-run-trace', () =>
    import('../runs/run-trace.js').then(() => warmAllRetryableLazy()),
  );
  void warmAllRetryableLazy();
}

let workbenchWarmupDone = false;

export function scheduleWorkbenchChunkWarmup(): () => void {
  if (workbenchWarmupDone || isSaveDataEnabled()) return () => {};
  let cancelled = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    if (cancelled || workbenchWarmupDone || isSaveDataEnabled()) return;
    workbenchWarmupDone = true;
    prefetchRunTraceRoute();
    prefetchSettingsShell();
    prefetchNewProjectRoute();
    prefetchProjectSettingsRoute();
    void warmAllRetryableLazy();
  };

  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      timerId = setTimeout(run, 32);
    });
  } else {
    timerId = setTimeout(run, 32);
  }

  return () => {
    cancelled = true;
    if (
      rafId !== null &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(rafId);
    }
    if (timerId !== null) clearTimeout(timerId);
  };
}

export function prefetchProjectChannel(qc: QueryClient, teamId: string, projectId: string): void {
  const channel = qc
    .getQueryData<ChiefThread[]>(['chiefThreads', teamId])
    ?.find((thread) => thread.projectId === projectId);
  if (channel === undefined) return;
  void qc.prefetchQuery(chiefQuery(teamId, channel.id));
  void qc.prefetchInfiniteQuery({
    ...conversationMessagesQuery(channel.id),
    staleTime: PREFETCH_FRESH_MS,
  });
}

export function scheduleIdlePrefetch(_qc: QueryClient, _teamId: string): () => void {
  if (isSaveDataEnabled()) return () => {};
  let cancelled = false;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    if (cancelled || isSaveDataEnabled()) return;
    prefetchSettingsShell();
    prefetchUsageRoute();
    prefetchNewProjectRoute();
    prefetchProjectSettingsRoute();
    prefetchRunTraceRoute();
  };

  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    idleId = window.requestIdleCallback(run, { timeout: 2500 });
  } else {
    timerId = setTimeout(run, 1200);
  }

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
