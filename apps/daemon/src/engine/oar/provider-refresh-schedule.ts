import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import type { ProviderCatalogCache } from './provider-catalog-cache.js';

export function formatProbeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function withAbortableProbeTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
  onError?: (error: unknown) => void,
): Promise<T | undefined> {
  if (parentSignal?.aborted) return undefined;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let task: Promise<T | undefined>;
    try {
      task = Promise.resolve(run(controller.signal)).catch((error: unknown) => {
        onError?.(error);
        return undefined;
      });
    } catch (error) {
      onError?.(error);
      task = Promise.resolve(undefined);
    }
    return await Promise.race([
      task,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export const DEFAULT_PROVIDER_REFRESH_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_PROVIDER_REFRESH_MIN_DELAY_MS = 1_000;

export interface ProviderRefreshScheduleOptions {
  readonly intervalMs?: number;
  readonly minDelayMs?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  readonly refreshOne: (runtimeId: string) => Promise<void>;
}

export interface ProviderRefreshSchedule {
  setProviders(
    entries: readonly Pick<
      OarRuntimeInventoryEntry,
      'runtime' | 'installState' | 'reason' | 'probedAt'
    >[],
  ): void;
  markRefreshed(runtimeId: string, atMs?: number): void;
  nextTarget(): string | undefined;
  tickDelayMs(): number | undefined;
  tickNow(): Promise<string | undefined>;
  start(): void;
  stop(): void;
  isRunning(): boolean;
  eligibleProviders(): string[];
}

export function isProviderRefreshEligible(
  entry: Pick<OarRuntimeInventoryEntry, 'installState' | 'reason'>,
): boolean {
  if (entry.installState !== 'available') return false;
  const reason = entry.reason?.toLowerCase() ?? '';
  if (reason.includes('dependency_missing') || reason.includes('not_found')) return false;
  return true;
}

export function createProviderRefreshSchedule(
  options: ProviderRefreshScheduleOptions,
): ProviderRefreshSchedule {
  const intervalMs = options.intervalMs ?? DEFAULT_PROVIDER_REFRESH_INTERVAL_MS;
  const minDelayMs = options.minDelayMs ?? DEFAULT_PROVIDER_REFRESH_MIN_DELAY_MS;
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;
  const log = options.log;

  const eligible = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let tickInFlight: Promise<string | undefined> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const stop = (): void => {
    running = false;
    clearTimer();
  };

  if (signal !== undefined && !signal.aborted) {
    signal.addEventListener('abort', stop, { once: true });
  }

  const pickNext = (): string | undefined => {
    let bestId: string | undefined;
    let bestAt = Number.POSITIVE_INFINITY;
    for (const [id, lastAt] of eligible.entries()) {
      if (lastAt < bestAt || (lastAt === bestAt && bestId !== undefined && id < bestId)) {
        bestId = id;
        bestAt = lastAt;
      }
    }
    return bestId;
  };

  const computeDelayMs = (): number | undefined => {
    const count = eligible.size;
    if (count === 0 || !Number.isFinite(intervalMs) || intervalMs <= 0) return undefined;
    return Math.max(minDelayMs, Math.floor(intervalMs / count));
  };

  const scheduleNext = (): void => {
    clearTimer();
    if (!running || signal?.aborted) return;
    const delayMs = computeDelayMs();
    if (delayMs === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!running || signal?.aborted) return;
      void runTick();
    }, delayMs);
    timer.unref?.();
  };

  const runTick = async (): Promise<string | undefined> => {
    if (signal?.aborted) return undefined;
    if (tickInFlight !== undefined) return tickInFlight;
    const target = pickNext();
    if (target === undefined) {
      scheduleNext();
      return undefined;
    }
    const work = (async (): Promise<string | undefined> => {
      try {
        await options.refreshOne(target);
      } catch (error) {
        log?.(
          `provider staggered refresh failed for ${target}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (eligible.has(target)) {
          eligible.set(target, now());
        }
        tickInFlight = undefined;
        scheduleNext();
      }
      return target;
    })();
    tickInFlight = work;
    return work;
  };

  return {
    setProviders(entries) {
      const next = new Set<string>();
      for (const entry of entries) {
        if (!isProviderRefreshEligible(entry)) continue;
        next.add(entry.runtime);
        if (!eligible.has(entry.runtime)) {
          const initialAt = Number.isFinite(entry.probedAt) ? entry.probedAt : 0;
          eligible.set(entry.runtime, initialAt);
        }
      }
      for (const id of [...eligible.keys()]) {
        if (!next.has(id)) eligible.delete(id);
      }
      if (running) {
        if (eligible.size === 0) {
          clearTimer();
        } else if (timer === undefined && tickInFlight === undefined) {
          scheduleNext();
        }
      }
    },
    markRefreshed(runtimeId, atMs) {
      if (!eligible.has(runtimeId)) return;
      eligible.set(runtimeId, atMs ?? now());
    },
    nextTarget: pickNext,
    tickDelayMs: computeDelayMs,
    tickNow: runTick,
    start() {
      if (signal?.aborted) return;
      running = true;
      if (timer === undefined && tickInFlight === undefined) {
        scheduleNext();
      }
    },
    stop,
    isRunning: () => running,
    eligibleProviders: () => [...eligible.keys()].sort(),
  };
}

export interface ProviderDiscoveryStateOptions {
  readonly catalogCache?: ProviderCatalogCache;
  readonly probeOneRuntime?: (runtimeId: string) => Promise<OarRuntimeInventoryEntry | undefined>;
  readonly resolveRuntimeBinary?: (runtimeId: string) => string | undefined;
  readonly refreshIntervalMs?: number;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
  readonly onUpdate: (runtimes: OarRuntimeInventoryEntry[]) => void;
}

export type PublicationDecision = 'publish' | 'keep_previous';

export function decidePublication(
  previous: OarRuntimeInventoryEntry | undefined,
  next: OarRuntimeInventoryEntry,
): PublicationDecision {
  if (previous === undefined) return 'publish';
  if (previous.installState === 'available') {
    if (next.installState === 'failed') return 'keep_previous';
    if (
      next.installState === 'available' &&
      next.authState === 'unknown' &&
      previous.authState === 'logged_in'
    ) {
      return 'keep_previous';
    }
  }
  return 'publish';
}

export function mergeRuntimeEntryPreservingModels(
  previous: OarRuntimeInventoryEntry | undefined,
  next: OarRuntimeInventoryEntry,
): OarRuntimeInventoryEntry {
  if (
    previous === undefined ||
    next.installState !== 'available' ||
    next.authState === 'logged_out' ||
    next.models !== undefined ||
    previous.installState !== 'available' ||
    previous.models === undefined ||
    previous.models.length === 0
  ) {
    return next;
  }
  if (
    previous.accountLabel !== undefined &&
    next.accountLabel !== undefined &&
    previous.accountLabel !== next.accountLabel
  ) {
    return next;
  }
  return { ...next, models: previous.models };
}

export interface ProviderDiscoveryState {
  getRuntimes(): OarRuntimeInventoryEntry[] | undefined;
  wasHydratedFromCache(): boolean;
  runInitialOrFullProbe(input: {
    readonly forceRefresh?: boolean;
    readonly probeRuntimes?: () => Promise<OarRuntimeInventoryEntry[]>;
    readonly probeOneRuntime?: (runtimeId: string) => Promise<OarRuntimeInventoryEntry | undefined>;
    readonly timeoutMs: number;
    readonly runtimesTimeoutMs: number;
    readonly signal?: AbortSignal;
    readonly recordSpawn: () => void;
    readonly withTimeout: <T>(
      run: (signal: AbortSignal) => Promise<T>,
      timeoutMs: number,
      parentSignal?: AbortSignal,
      onError?: (error: unknown) => void,
    ) => Promise<T | undefined>;
    readonly formatError: (error: unknown) => string;
  }): Promise<void> | undefined;
  retryIncomplete(
    runtimeIds: readonly string[],
    input: {
      readonly probeOneRuntime: (
        runtimeId: string,
      ) => Promise<OarRuntimeInventoryEntry | undefined>;
      readonly timeoutMs: number;
      readonly signal?: AbortSignal;
      readonly recordSpawn: () => void;
      readonly withTimeout: <T>(
        run: (signal: AbortSignal) => Promise<T>,
        timeoutMs: number,
        parentSignal?: AbortSignal,
        onError?: (error: unknown) => void,
      ) => Promise<T | undefined>;
      readonly formatError: (error: unknown) => string;
    },
  ): Promise<void> | undefined;
  stop(): void;
}

export function createProviderDiscoveryState(
  options: ProviderDiscoveryStateOptions,
): ProviderDiscoveryState {
  const hydration = options.catalogCache?.hydrateMatching();
  let runtimes: OarRuntimeInventoryEntry[] | undefined =
    hydration !== undefined && hydration.matched.length > 0 ? [...hydration.matched] : undefined;
  let pendingInvalidated: string[] = hydration !== undefined ? [...hydration.invalidated] : [];
  const skipInitial =
    hydration !== undefined && hydration.matched.length > 0 && hydration.invalidated.length === 0;

  const schedule = options.probeOneRuntime
    ? createProviderRefreshSchedule({
        ...(options.refreshIntervalMs !== undefined
          ? { intervalMs: options.refreshIntervalMs }
          : {}),
        now: options.now,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        log: options.log,
        refreshOne: async (runtimeId) => {
          const next = await options.probeOneRuntime?.(runtimeId);
          if (next !== undefined) applySingle(next);
        },
      })
    : undefined;

  const persistEntry = (entry: OarRuntimeInventoryEntry): void => {
    if (options.catalogCache === undefined) return;
    if (entry.installState === 'available') {
      options.catalogCache.set(entry.runtime, options.resolveRuntimeBinary?.(entry.runtime), entry);
    } else if (entry.installState === 'not_found' || entry.installState === 'unsupported') {
      options.catalogCache.invalidate(entry.runtime);
    }
  };

  const applyInventory = (next: OarRuntimeInventoryEntry[]): void => {
    const prevById = new Map((runtimes ?? []).map((item) => [item.runtime, item]));
    const merged: OarRuntimeInventoryEntry[] = [];
    for (const entry of next) {
      const previous = prevById.get(entry.runtime);
      if (decidePublication(previous, entry) === 'keep_previous' && previous !== undefined) {
        merged.push(previous);
      } else {
        const nextEntry = mergeRuntimeEntryPreservingModels(previous, entry);
        merged.push(nextEntry);
        persistEntry(nextEntry);
      }
    }
    runtimes = merged;
    if (schedule !== undefined) {
      schedule.setProviders(runtimes);
      schedule.start();
    }
    options.onUpdate(runtimes);
  };

  const applySingle = (entry: OarRuntimeInventoryEntry): void => {
    const current = runtimes ? [...runtimes] : [];
    const idx = current.findIndex((item) => item.runtime === entry.runtime);
    const previous = idx >= 0 ? current[idx] : undefined;
    if (decidePublication(previous, entry) === 'keep_previous') return;
    const nextEntry = mergeRuntimeEntryPreservingModels(previous, entry);
    if (idx >= 0) current[idx] = nextEntry;
    else current.push(nextEntry);
    current.sort((a, b) => (a.runtime < b.runtime ? -1 : a.runtime > b.runtime ? 1 : 0));
    runtimes = current;
    persistEntry(nextEntry);
    if (schedule !== undefined) {
      schedule.setProviders(runtimes);
      schedule.start();
    }
    options.onUpdate(runtimes);
  };

  if (schedule !== undefined && runtimes !== undefined) {
    schedule.setProviders(runtimes);
    schedule.start();
  }

  return {
    getRuntimes: () => runtimes,
    wasHydratedFromCache: () => skipInitial,
    retryIncomplete(runtimeIds, input) {
      if (runtimeIds.length === 0 || input.signal?.aborted) return undefined;
      return Promise.all(
        runtimeIds.map((id) => {
          input.recordSpawn();
          return input
            .withTimeout(
              () => input.probeOneRuntime(id),
              input.timeoutMs,
              input.signal,
              (error) => options.log(`presence ${id} retry failed: ${input.formatError(error)}`),
            )
            .then((entry) => {
              if (entry !== undefined) applySingle(entry);
            });
        }),
      ).then(() => {});
    },
    runInitialOrFullProbe(input) {
      if (input.probeRuntimes === undefined || input.signal?.aborted) return undefined;
      const invalidated = input.forceRefresh ? [] : pendingInvalidated;
      if (!input.forceRefresh) pendingInvalidated = [];
      if (!input.forceRefresh && invalidated.length > 0 && input.probeOneRuntime !== undefined) {
        const probeOne = input.probeOneRuntime;
        input.recordSpawn();
        return Promise.all(
          invalidated.map((id) =>
            input
              .withTimeout(
                () => probeOne(id),
                input.timeoutMs,
                input.signal,
                (error) => options.log(`presence ${id} probe failed: ${input.formatError(error)}`),
              )
              .then((entry) => {
                if (entry !== undefined) applySingle(entry);
              }),
          ),
        ).then(() => {});
      }
      if (!input.forceRefresh && skipInitial) return undefined;
      const probeFn = input.probeRuntimes;
      input.recordSpawn();
      return input
        .withTimeout<OarRuntimeInventoryEntry[]>(
          async () => await probeFn(),
          input.runtimesTimeoutMs,
          input.signal,
          (error) => options.log(`presence runtimes probe failed: ${input.formatError(error)}`),
        )
        .then((next) => {
          if (next !== undefined && next.length > 0) applyInventory(next);
        });
    },
    stop: () => schedule?.stop(),
  };
}
