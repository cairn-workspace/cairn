import type { QueryClient } from '@tanstack/react-query';

export interface RoutePrefetchHandlers {
  prefetchSettingsShell: (qc?: QueryClient, teamId?: string) => void;
  prefetchNewProjectRoute: () => void;
  prefetchProjectChannel: (qc: QueryClient, teamId: string, projectId: string) => void;
  prefetchProjectSettingsRoute: (qc?: QueryClient, teamId?: string, projectId?: string) => void;
  prefetchRunTraceRoute: () => void;
  scheduleWorkbenchChunkWarmup: () => () => void;
}

const noop = () => {};
const noopCleanup = () => noop;

const DEFAULT_HANDLERS: RoutePrefetchHandlers = {
  prefetchSettingsShell: noop,
  prefetchNewProjectRoute: noop,
  prefetchProjectChannel: noop,
  prefetchProjectSettingsRoute: noop,
  prefetchRunTraceRoute: noop,
  scheduleWorkbenchChunkWarmup: noopCleanup,
};

let handlers: RoutePrefetchHandlers = DEFAULT_HANDLERS;

export function registerRoutePrefetchHandlers(next: RoutePrefetchHandlers): void {
  handlers = next;
}

export function resetRoutePrefetchHandlers(): void {
  handlers = DEFAULT_HANDLERS;
}

export function prefetchSettingsShell(qc?: QueryClient, teamId?: string): void {
  handlers.prefetchSettingsShell(qc, teamId);
}

export function prefetchNewProjectRoute(): void {
  handlers.prefetchNewProjectRoute();
}

export function prefetchProjectChannel(qc: QueryClient, teamId: string, projectId: string): void {
  handlers.prefetchProjectChannel(qc, teamId, projectId);
}

export function prefetchProjectSettingsRoute(
  qc?: QueryClient,
  teamId?: string,
  projectId?: string,
): void {
  handlers.prefetchProjectSettingsRoute(qc, teamId, projectId);
}

export function prefetchRunTraceRoute(): void {
  handlers.prefetchRunTraceRoute();
}

export function scheduleWorkbenchChunkWarmup(): () => void {
  return handlers.scheduleWorkbenchChunkWarmup();
}
