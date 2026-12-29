import type { CairnBootstrap } from "../../api/types";
import { writeCachedBootstrap } from "../../lib/offline-cache";

export const BOOTSTRAP_CACHE_MIN_INTERVAL_MS = 60_000;

const VOLATILE_FINGERPRINT_KEYS = new Set([
  "resumeExpiresInMs",
  "lastProgressAt",
  "lastSeenAt",
  "workspaceDisk",
  "strain",
  "hardware",
]);

function mixHash(hash: number, str: string): number {
  let h = hash;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function hashValue(value: unknown, state: { h1: number; h2: number }, parentKey?: string): void {
  if (value === null) {
    state.h1 = mixHash(state.h1, "null;");
    state.h2 = mixHash(state.h2, "0;");
    return;
  }
  const kind = typeof value;
  if (kind === "string") {
    const s = value as string;
    state.h1 = mixHash(state.h1, `s:${s.length}:`);
    state.h1 = mixHash(state.h1, s);
    state.h2 = mixHash(state.h2, s);
    state.h2 = mixHash(state.h2, ";");
    return;
  }
  if (kind === "number" || kind === "boolean") {
    const s = `${kind[0]}:${String(value)};`;
    state.h1 = mixHash(state.h1, s);
    state.h2 = mixHash(state.h2, s);
    return;
  }
  if (Array.isArray(value)) {
    state.h1 = mixHash(state.h1, `[${value.length}:`);
    state.h2 = mixHash(state.h2, `[${value.length}:`);
    for (let i = 0; i < value.length; i += 1) {
      hashValue(value[i], state);
    }
    state.h1 = mixHash(state.h1, "]");
    state.h2 = mixHash(state.h2, "]");
    return;
  }
  if (kind === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    state.h1 = mixHash(state.h1, "{");
    state.h2 = mixHash(state.h2, "{");
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      if (VOLATILE_FINGERPRINT_KEYS.has(k)) continue;
      if (parentKey === "topModels" && k === "updatedAt") continue;
      const v = obj[k];
      if (v === undefined) continue;
      state.h1 = mixHash(state.h1, `${k}=`);
      state.h2 = mixHash(state.h2, `${k}=`);
      hashValue(v, state, k);
    }
    state.h1 = mixHash(state.h1, "}");
    state.h2 = mixHash(state.h2, "}");
  }
}

export function bootstrapCacheFingerprint(data: CairnBootstrap): string {
  const state = { h1: 0x811c9dc5, h2: 0x9e3779b1 };
  hashValue(data, state);
  return `${state.h1.toString(16)}:${state.h2.toString(16)}`;
}

interface HostPersistState {
  lastWrittenFingerprint: string | null;
  lastWrittenAt: number;
  pending: { data: CairnBootstrap; fingerprint: string } | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const stateByHost = new Map<string, HostPersistState>();

function entryOf(cacheKey: string): HostPersistState {
  let entry = stateByHost.get(cacheKey);
  if (!entry) {
    entry = {
      lastWrittenFingerprint: null,
      lastWrittenAt: 0,
      pending: null,
      timer: null,
    };
    stateByHost.set(cacheKey, entry);
  }
  return entry;
}

function flushNow(
  cacheKey: string,
  entry: HostPersistState,
  data: CairnBootstrap,
  fingerprint: string,
  now: () => number,
  writer: (key: string, value: CairnBootstrap) => Promise<void>,
): Promise<void> {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.pending = null;
  entry.lastWrittenFingerprint = fingerprint;
  entry.lastWrittenAt = now();
  return writer(cacheKey, data);
}

export function persistBootstrapCache(
  cacheKey: string,
  data: CairnBootstrap,
  opts?: {
    immediate?: boolean;
    minIntervalMs?: number;
    now?: () => number;
    writer?: (key: string, value: CairnBootstrap) => Promise<void>;
  },
): Promise<void> {
  const now = opts?.now ?? Date.now;
  const writer = opts?.writer ?? writeCachedBootstrap;
  const minIntervalMs = opts?.minIntervalMs ?? BOOTSTRAP_CACHE_MIN_INTERVAL_MS;
  const entry = entryOf(cacheKey);
  const fingerprint = bootstrapCacheFingerprint(data);

  if (fingerprint === entry.lastWrittenFingerprint) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.pending = null;
    return Promise.resolve();
  }

  const elapsed = entry.lastWrittenAt > 0 ? now() - entry.lastWrittenAt : minIntervalMs;
  if (opts?.immediate === true || elapsed >= minIntervalMs) {
    return flushNow(cacheKey, entry, data, fingerprint, now, writer);
  }

  entry.pending = { data, fingerprint };
  if (!entry.timer) {
    const delay = Math.max(0, minIntervalMs - elapsed);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const queued = entry.pending;
      entry.pending = null;
      if (!queued || queued.fingerprint === entry.lastWrittenFingerprint) return;
      void flushNow(cacheKey, entry, queued.data, queued.fingerprint, now, writer);
    }, delay);
  }
  return Promise.resolve();
}

export function resetBootstrapCachePersistence(cacheKey?: string): void {
  if (cacheKey !== undefined) {
    const entry = stateByHost.get(cacheKey);
    if (entry?.timer) clearTimeout(entry.timer);
    stateByHost.delete(cacheKey);
    return;
  }
  for (const entry of stateByHost.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  stateByHost.clear();
}
