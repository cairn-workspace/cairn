import type { BigIntStats } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  isStatSafeToReuse,
  lruGet,
  lruSet,
  SKILL_FS_CACHE_RACILY_CLEAN_MS,
  statFingerprintMatches,
  statFingerprintOf,
} from '../src/integrations/skill-fs-cache.js';

function fakeStat(overrides: Partial<BigIntStats> = {}): BigIntStats {
  return {
    dev: 1n,
    ino: 2n,
    size: 100n,
    mode: 33188n,
    mtimeNs: 1_000_000_000n,
    ctimeNs: 1_000_000_000n,
    ...overrides,
  } as BigIntStats;
}

describe('skill-fs-cache', () => {
  it('matches identical stat fingerprints and detects changes to any tracked field', () => {
    const base = fakeStat();
    const fp = statFingerprintOf(base);
    expect(statFingerprintMatches(fp, base)).toBe(true);
    expect(statFingerprintMatches(fp, fakeStat({ dev: 9n }))).toBe(false);
    expect(statFingerprintMatches(fp, fakeStat({ ino: 9n }))).toBe(false);
    expect(statFingerprintMatches(fp, fakeStat({ size: 101n }))).toBe(false);
    expect(statFingerprintMatches(fp, fakeStat({ mode: 33261n }))).toBe(false);
    expect(statFingerprintMatches(fp, fakeStat({ mtimeNs: 2_000_000_000n }))).toBe(false);
    expect(statFingerprintMatches(fp, fakeStat({ ctimeNs: 2_000_000_000n }))).toBe(false);
  });

  it('enforces the racily-clean window against max(mtimeNs, ctimeNs)', () => {
    const st = fakeStat({ mtimeNs: 1_000_000_000n, ctimeNs: 1_050_000_000n });
    expect(isStatSafeToReuse(st, 1050 + SKILL_FS_CACHE_RACILY_CLEAN_MS - 1)).toBe(false);
    expect(isStatSafeToReuse(st, 1050 + SKILL_FS_CACHE_RACILY_CLEAN_MS)).toBe(true);
  });

  it('promotes accessed keys on lruGet and evicts oldest entry on lruSet', () => {
    const cache = new Map<string, number>();
    lruSet(cache, 'a', 1, 2);
    lruSet(cache, 'b', 2, 2);
    expect(lruGet(cache, 'missing')).toBeUndefined();
    expect(lruGet(cache, 'a')).toBe(1);
    lruSet(cache, 'c', 3, 2);
    expect([...cache.keys()]).toEqual(['a', 'c']);
    lruSet(cache, 'a', 10, 2);
    expect([...cache.entries()]).toEqual([
      ['c', 3],
      ['a', 10],
    ]);
  });
});
