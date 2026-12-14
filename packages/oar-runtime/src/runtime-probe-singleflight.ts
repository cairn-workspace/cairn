const DEFAULT_COALESCE_WINDOW_MS = 200;

interface ProbeEntry {
  inFlight?: Promise<unknown>;
  result?: unknown;
  resolvedAtMs?: number;
}

const runtimeProbeRegistry = new WeakMap<object, Map<string, ProbeEntry>>();

export interface SingleFlightProbeOptions {
  readonly scopeKey?: string;
  readonly forceRefresh?: boolean;
  readonly coalesceWindowMs?: number;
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
    entry = {};
    map.set(key, entry);
  }

  if (options.forceRefresh) {
    entry.result = undefined;
    entry.resolvedAtMs = undefined;
  }

  if (entry.inFlight !== undefined) {
    return entry.inFlight as Promise<T>;
  }

  const coalesceMs = options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
  const nowMs = Date.now();
  if (
    !options.forceRefresh &&
    entry.resolvedAtMs !== undefined &&
    nowMs - entry.resolvedAtMs < coalesceMs
  ) {
    return Promise.resolve(entry.result as T);
  }

  let rawPromise: Promise<T>;
  try {
    rawPromise = Promise.resolve(run());
  } catch (err) {
    return Promise.reject(err);
  }
  const promise = rawPromise.then(
    (value) => {
      entry.result = value;
      entry.resolvedAtMs = Date.now();
      entry.inFlight = undefined;
      return value;
    },
    (err) => {
      entry.inFlight = undefined;
      throw err;
    },
  );
  entry.inFlight = promise;
  return promise;
}
