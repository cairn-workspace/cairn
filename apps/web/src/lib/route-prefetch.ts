import type { ChiefThread } from '@cairn/shared';
import type { QueryClient } from '@tanstack/react-query';
import {
  chiefQuery,
  conversationMessagesQuery,
  PREFETCH_FRESH_MS,
  serverVersionQuery,
} from '../api/hooks.js';
import { routingSettingsQuery } from '../api/routing-settings.js';
import { conversationUsageQuery, dailyUsageQuery } from '../api/usage-daily.js';
import { storedSettingsSection } from '../settings/settings-href.js';
import { USAGE_FETCH_DAYS } from '../usage/usage-model.js';
import {
  evictObserverlessError,
  logPrefetchFailure,
  prefetchQueryQuiet,
  prefetchSettingsSection,
  warmupChunk,
} from './settings-prefetch.js';

export { prefetchSettingsSection };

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
    ],
    400,
  );
}
