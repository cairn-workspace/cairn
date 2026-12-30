import type { BigIntStats } from 'node:fs';

export const SKILL_FS_CACHE_RACILY_CLEAN_MS = 20;
export const REFLEXION_ORIGIN_MARKER = '- Origin: reflexion';

export interface StatFingerprint {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mode: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export function statFingerprintOf(st: BigIntStats): StatFingerprint {
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mode: st.mode,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

export function statFingerprintMatches(a: StatFingerprint, st: BigIntStats): boolean {
  return (
    a.dev === st.dev &&
    a.ino === st.ino &&
    a.size === st.size &&
    a.mode === st.mode &&
    a.mtimeNs === st.mtimeNs &&
    a.ctimeNs === st.ctimeNs
  );
}

export function isStatSafeToReuse(st: BigIntStats, now: number): boolean {
  const latestNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  const latestMs = Number(latestNs / 1_000_000n);
  return now - latestMs >= SKILL_FS_CACHE_RACILY_CLEAN_MS;
}

export function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}
