import { nowMs } from '../../../lib/ids.js';
import { disposeThreadSession } from './session-lifecycle.js';
import type { ManagedThreadSession, SupervisorState } from './types.js';

export const DEFAULT_COORDINATOR_IDLE_CLOSE_MS = 30 * 60_000;
const MIN_IDLE_SWEEP_INTERVAL_MS = 10;
const MAX_IDLE_SWEEP_INTERVAL_MS = 60_000;

export function resolveIdleSweepIntervalMs(idleCloseMs: number, overrideMs?: number): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) {
    return overrideMs;
  }
  return Math.max(
    MIN_IDLE_SWEEP_INTERVAL_MS,
    Math.min(Math.floor(idleCloseMs / 4), MAX_IDLE_SWEEP_INTERVAL_MS),
  );
}

export function touchManagedSessionActivity(
  state: SupervisorState,
  managed: ManagedThreadSession,
): void {
  state.lastActiveBySession.set(managed, (state.deps.now ?? nowMs)());
}

export function isManagedSessionIdleEligible(
  state: SupervisorState,
  threadId: string,
  managed: ManagedThreadSession,
  now: number,
  idleCloseMs: number,
): boolean {
  if (state.disposingAll || state.threads.get(threadId) !== managed) return false;
  if (
    managed.inFlight !== null ||
    managed.processingQueue ||
    managed.queue.length > 0 ||
    managed.shadowCompaction !== null
  ) {
    return false;
  }
  if (
    state.openingTurns.has(threadId) ||
    state.openingSessions.has(threadId) ||
    state.refreshingTools.has(threadId) ||
    state.pendingDisposals.has(threadId)
  ) {
    return false;
  }
  if (state.deps.isThreadBusy?.(threadId) === true) return false;

  const lastActiveAt = state.lastActiveBySession.get(managed);
  if (lastActiveAt === undefined) {
    state.lastActiveBySession.set(managed, now);
    return false;
  }
  return now - lastActiveAt >= idleCloseMs;
}

/**
 * Dispose Coordinator thread sessions that have remained cold and idle for at least
 * `idleCloseMs`. Active, queued, opening, refreshing, or externally busy threads are
 * never interrupted; DB conversation history stays intact so the next message
 * transparently resumes or cold-starts via `buildColdStartHandoff`.
 */
export async function evictIdleSessions(
  state: SupervisorState,
  idleCloseMs?: number,
): Promise<string[]> {
  const effectiveIdleCloseMs = idleCloseMs ?? state.deps.idleCloseMs ?? 0;
  if (state.disposingAll || !Number.isFinite(effectiveIdleCloseMs) || effectiveIdleCloseMs <= 0) {
    return [];
  }
  const now = (state.deps.now ?? nowMs)();
  const evicted: string[] = [];
  for (const [threadId, managed] of [...state.threads.entries()]) {
    if (!isManagedSessionIdleEligible(state, threadId, managed, now, effectiveIdleCloseMs)) {
      continue;
    }
    try {
      await disposeThreadSession(state, threadId);
      evicted.push(threadId);
    } catch (error) {
      state.deps.logger?.warn(
        { event: 'oar_coordinator_idle_eviction_failed', threadId, error: String(error) },
        'failed to evict idle coordinator session',
      );
    }
  }
  if (evicted.length > 0) {
    state.deps.logger?.info?.(
      {
        event: 'oar_coordinator_idle_evicted',
        count: evicted.length,
        threadIds: evicted,
        idleCloseMs: effectiveIdleCloseMs,
      },
      'evicted idle coordinator thread sessions',
    );
  }
  return evicted;
}

export function startIdleEvictionTimer(state: SupervisorState): void {
  clearIdleEvictionTimer(state);
  const idleCloseMs = state.deps.idleCloseMs ?? 0;
  if (!Number.isFinite(idleCloseMs) || idleCloseMs <= 0) return;
  const intervalMs = resolveIdleSweepIntervalMs(idleCloseMs, state.deps.idleSweepIntervalMs);
  const timer = setInterval(() => {
    void evictIdleSessions(state).catch((error: unknown) => {
      state.deps.logger?.warn(
        { event: 'oar_coordinator_idle_sweep_failed', error: String(error) },
        'coordinator idle eviction sweep failed',
      );
    });
  }, intervalMs);
  timer.unref?.();
  state.idleEvictionTimer = timer;
}

export function clearIdleEvictionTimer(state: SupervisorState): void {
  if (state.idleEvictionTimer !== null) {
    clearInterval(state.idleEvictionTimer);
    state.idleEvictionTimer = null;
  }
}
