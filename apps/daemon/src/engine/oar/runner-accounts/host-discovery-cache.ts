import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RunnerAccountVendor } from './types.js';

export const HOST_DISCOVERY_CACHE_VERSION = 1;
export const HOST_DISCOVERY_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;

export interface HostDiscoveryCacheEntry {
  readonly loggedIn: boolean;
  readonly identity?: string;
  readonly plan?: string;
  readonly fingerprint: string;
  readonly cachedAt: number;
}

interface HostDiscoveryCacheFile {
  readonly version: typeof HOST_DISCOVERY_CACHE_VERSION;
  readonly vendors: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>;
}

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function warnCacheError(
  op: string,
  filePath: string,
  err: unknown,
  onWarn?: (m: string) => void,
): void {
  const detail = err instanceof Error ? err.message : String(err);
  const msg = `[host-discovery-cache] ${op} failed for ${filePath}: ${detail}`;
  if (onWarn) onWarn(msg);
  else console.warn(msg);
}

export function computeCredentialFingerprint(
  paths: readonly string[],
  onWarn?: (m: string) => void,
): string | undefined {
  const parts: string[] = [];
  for (const filePath of paths) {
    try {
      const st = statSync(filePath);
      if (!st.isFile()) continue;
      parts.push(`${filePath}|${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch (err) {
      if (!isMissingPathError(err)) warnCacheError('stat', filePath, err, onWarn);
    }
  }
  return parts.length > 0 ? parts.sort().join(';') : undefined;
}

export function loadHostDiscoveryCache(
  filePath: string,
  onWarn?: (m: string) => void,
): Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>> {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<HostDiscoveryCacheFile>;
    if (
      raw?.version !== HOST_DISCOVERY_CACHE_VERSION ||
      !raw.vendors ||
      typeof raw.vendors !== 'object'
    ) {
      return {};
    }
    return raw.vendors;
  } catch (err) {
    if (!isMissingPathError(err)) warnCacheError('load', filePath, err, onWarn);
    return {};
  }
}

export function saveHostDiscoveryCache(
  filePath: string,
  vendors: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>,
  onWarn?: (m: string) => void,
): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const payload: HostDiscoveryCacheFile = {
      version: HOST_DISCOVERY_CACHE_VERSION,
      vendors,
    };
    const tmp = `${filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    warnCacheError('save', filePath, err, onWarn);
    return;
  }
}

export function readFreshCachedHostLogin(
  cache: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>,
  vendor: RunnerAccountVendor,
  currentFingerprint: string | undefined,
): HostDiscoveryCacheEntry | undefined {
  const entry = cache[vendor];
  if (entry?.loggedIn !== true) return undefined;
  if (currentFingerprint !== undefined && entry.fingerprint !== currentFingerprint) {
    return undefined;
  }
  return entry;
}

export function isFreshCachedSignedOut(
  cache: Partial<Record<RunnerAccountVendor, HostDiscoveryCacheEntry>>,
  vendor: RunnerAccountVendor,
  currentFingerprint: string | undefined,
  now: number = Date.now(),
): boolean {
  const entry = cache[vendor];
  if (entry?.loggedIn !== false) return false;
  if (currentFingerprint === undefined || entry.fingerprint !== currentFingerprint) {
    return false;
  }
  return now - entry.cachedAt <= HOST_DISCOVERY_NEGATIVE_TTL_MS;
}
