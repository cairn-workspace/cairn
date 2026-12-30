import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { isAccountVendor, isHarnessRuntime } from '@cairn/shared';

export const PROVIDER_CATALOG_CACHE_VERSION = 1;

export interface ProviderCatalogCacheEntry {
  readonly runtime: string;
  readonly command: string;
  readonly fingerprint: string;
  readonly entry: OarRuntimeInventoryEntry;
  readonly cachedAt: number;
}

interface ProviderCatalogCacheFile {
  readonly version: typeof PROVIDER_CATALOG_CACHE_VERSION;
  readonly entries: Record<string, ProviderCatalogCacheEntry>;
}

export interface ProviderCatalogHydrationResult {
  readonly matched: OarRuntimeInventoryEntry[];
  readonly invalidated: string[];
}

export interface ProviderCatalogCacheOptions {
  readonly filePath: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly stat?: (path: string) => { readonly mtimeMs: number; readonly size: number };
}

export interface ProviderCatalogCache {
  readonly filePath: string;
  get(runtime: string, fingerprint: string): OarRuntimeInventoryEntry | undefined;
  getEntry(runtime: string): ProviderCatalogCacheEntry | undefined;
  set(runtime: string, command: string | undefined, entry: OarRuntimeInventoryEntry): boolean;
  invalidate(runtime?: string): void;
  hydrateMatching(runtimeIds?: readonly string[]): ProviderCatalogHydrationResult;
  snapshot(): OarRuntimeInventoryEntry[];
}

export function computeBinaryFingerprint(
  command: string | undefined,
  version: string | undefined,
  statFn: (path: string) => { readonly mtimeMs: number; readonly size: number } = statSync,
): string | undefined {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (trimmed === '') return undefined;
  try {
    const st = statFn(trimmed);
    return `${trimmed}|${Math.trunc(st.mtimeMs)}:${st.size}:${version ?? ''}`;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidEntry(value: unknown): value is ProviderCatalogCacheEntry {
  if (!isRecord(value)) return false;
  if (
    typeof value.runtime !== 'string' ||
    (!isHarnessRuntime(value.runtime) && !isAccountVendor(value.runtime))
  ) {
    return false;
  }
  if (typeof value.command !== 'string' || value.command.trim() === '') return false;
  if (typeof value.fingerprint !== 'string' || value.fingerprint.trim() === '') return false;
  if (typeof value.cachedAt !== 'number' || !Number.isFinite(value.cachedAt)) return false;
  if (!isRecord(value.entry)) return false;
  return (
    value.entry.runtime === value.runtime &&
    value.entry.installState === 'available' &&
    typeof value.entry.probedAt === 'number'
  );
}

function readCacheFile(
  filePath: string,
  log?: (line: string) => void,
): Map<string, ProviderCatalogCacheEntry> {
  const entries = new Map<string, ProviderCatalogCacheEntry>();
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      log?.(
        `provider catalog cache read failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return entries;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log?.(
      `provider catalog cache corrupted, resetting: ${error instanceof Error ? error.message : String(error)}`,
    );
    return entries;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== PROVIDER_CATALOG_CACHE_VERSION ||
    !isRecord(parsed.entries)
  ) {
    log?.('provider catalog cache schema mismatch, resetting');
    return entries;
  }
  for (const [key, item] of Object.entries(parsed.entries)) {
    if (isValidEntry(item) && item.runtime === key) {
      entries.set(key, item);
    }
  }
  return entries;
}

let tmpCounter = 0;

function writeCacheFileAtomic(
  filePath: string,
  entries: ReadonlyMap<string, ProviderCatalogCacheEntry>,
  log?: (line: string) => void,
): void {
  const payload: ProviderCatalogCacheFile = {
    version: PROVIDER_CATALOG_CACHE_VERSION,
    entries: Object.fromEntries(
      [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
  tmpCounter += 1;
  const tmpPath = `${filePath}.${process.pid}.${tmpCounter}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      console.warn('[provider-catalog-cache] failed to remove temp cache file', {
        tmpPath,
        err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    }
    log?.(
      `provider catalog cache write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function createProviderCatalogCache(
  options: ProviderCatalogCacheOptions,
): ProviderCatalogCache {
  const now = options.now ?? (() => Date.now());
  const statFn = options.stat ?? statSync;
  const entries = readCacheFile(options.filePath, options.log);

  const flush = (): void => {
    writeCacheFileAtomic(options.filePath, entries, options.log);
  };

  return {
    filePath: options.filePath,
    get(runtime, fingerprint) {
      const stored = entries.get(runtime);
      if (stored === undefined || stored.fingerprint !== fingerprint) return undefined;
      return stored.entry;
    },
    getEntry(runtime) {
      return entries.get(runtime);
    },
    set(runtime, command, entry) {
      if (entry.installState !== 'available') {
        if (entries.delete(runtime)) flush();
        return false;
      }
      const fingerprint = computeBinaryFingerprint(command, entry.version, statFn);
      if (fingerprint === undefined || command === undefined) return false;
      entries.set(runtime, {
        runtime,
        command: command.trim(),
        fingerprint,
        entry: { ...entry },
        cachedAt: now(),
      });
      flush();
      return true;
    },
    invalidate(runtime) {
      if (runtime === undefined) {
        if (entries.size === 0) return;
        entries.clear();
        flush();
        return;
      }
      if (entries.delete(runtime)) flush();
    },
    hydrateMatching(runtimeIds) {
      const filter = runtimeIds !== undefined ? new Set(runtimeIds) : undefined;
      const matched: OarRuntimeInventoryEntry[] = [];
      const invalidated: string[] = [];
      let dirty = false;
      for (const [runtime, stored] of [...entries.entries()]) {
        if (filter !== undefined && !filter.has(runtime)) continue;
        const currentFingerprint = computeBinaryFingerprint(
          stored.command,
          stored.entry.version,
          statFn,
        );
        if (currentFingerprint === stored.fingerprint) {
          matched.push(stored.entry);
        } else {
          entries.delete(runtime);
          invalidated.push(runtime);
          dirty = true;
        }
      }
      if (dirty) flush();
      matched.sort((a, b) => (a.runtime < b.runtime ? -1 : a.runtime > b.runtime ? 1 : 0));
      invalidated.sort();
      return { matched, invalidated };
    },
    snapshot() {
      return [...entries.values()]
        .map((item) => item.entry)
        .sort((a, b) => (a.runtime < b.runtime ? -1 : a.runtime > b.runtime ? 1 : 0));
    },
  };
}
