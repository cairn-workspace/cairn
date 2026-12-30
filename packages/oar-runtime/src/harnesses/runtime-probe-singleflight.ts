const DEFAULT_COALESCE_WINDOW_MS = 200;
const DEFAULT_MAX_IN_FLIGHT_MS = 30_000;

interface ProbeEntry {
  generation: number;
  inFlight?: Promise<unknown>;
  inFlightStartedAtMs?: number;
  result?: unknown;
  resolvedAtMs?: number;
}

const runtimeProbeRegistry = new WeakMap<object, Map<string, ProbeEntry>>();

export interface SingleFlightProbeOptions {
  readonly scopeKey?: string;
  readonly forceRefresh?: boolean;
  readonly coalesceWindowMs?: number;
  readonly maxInFlightMs?: number;
}

export function singleFlightRuntimeProbe<T>(
  runtime: object,
  operation: string,
  run: () => Promise<T>,
  options: SingleFlightProbeOptions = {},
): Promise<T> {
  const key = options.scopeKey ? `${operation}:${options.scopeKey}` : operation;
  let map = runtimeProbeRegistry.get(runtime);
  if (!map) {
    map = new Map<string, ProbeEntry>();
    runtimeProbeRegistry.set(runtime, map);
  }
  let entry = map.get(key);
  if (!entry) {
    entry = { generation: 0 };
    map.set(key, entry);
  }

  const nowMs = Date.now();
  const maxInFlightMs = options.maxInFlightMs ?? DEFAULT_MAX_IN_FLIGHT_MS;
  const inFlightTimedOut =
    entry.inFlight !== undefined &&
    entry.inFlightStartedAtMs !== undefined &&
    maxInFlightMs > 0 &&
    nowMs - entry.inFlightStartedAtMs >= maxInFlightMs;

  if (options.forceRefresh) {
    entry.generation += 1;
    entry.inFlight = undefined;
    entry.inFlightStartedAtMs = undefined;
    entry.result = undefined;
    entry.resolvedAtMs = undefined;
  } else if (inFlightTimedOut) {
    entry.generation += 1;
    entry.inFlight = undefined;
    entry.inFlightStartedAtMs = undefined;
  }

  if (entry.inFlight !== undefined) {
    return entry.inFlight as Promise<T>;
  }

  const coalesceMs = options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
  if (
    !options.forceRefresh &&
    entry.resolvedAtMs !== undefined &&
    nowMs - entry.resolvedAtMs < coalesceMs
  ) {
    return Promise.resolve(entry.result as T);
  }

  entry.generation += 1;
  const generation = entry.generation;
  let rawPromise: Promise<T>;
  try {
    rawPromise = Promise.resolve(run());
  } catch (err) {
    return Promise.reject(err);
  }
  const promise = rawPromise.then(
    (value) => {
      if (entry.generation === generation) {
        entry.result = value;
        entry.resolvedAtMs = Date.now();
        entry.inFlight = undefined;
        entry.inFlightStartedAtMs = undefined;
      }
      return value;
    },
    (err) => {
      if (entry.generation === generation) {
        entry.inFlight = undefined;
        entry.inFlightStartedAtMs = undefined;
      }
      throw err;
    },
  );
  entry.inFlight = promise;
  entry.inFlightStartedAtMs = nowMs;
  return promise;
}
