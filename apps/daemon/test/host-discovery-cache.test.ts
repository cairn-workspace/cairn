import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeCredentialFingerprint,
  HOST_DISCOVERY_CACHE_VERSION,
  HOST_DISCOVERY_NEGATIVE_TTL_MS,
  isFreshCachedSignedOut,
  loadHostDiscoveryCache,
  readFreshCachedHostLogin,
  saveHostDiscoveryCache,
} from '../src/engine/oar/runner-accounts/host-discovery-cache.js';

const dirs: string[] = [];
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'cairn-hdc-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('host-discovery-cache error visibility', () => {
  it('stays quiet on ENOENT and warns on corrupt JSON', () => {
    const d = mk();
    const w: string[] = [];
    expect(loadHostDiscoveryCache(join(d, 'missing.json'), (m) => w.push(m))).toEqual({});
    expect(w).toEqual([]);
    const p = join(d, 'bad.json');
    writeFileSync(p, '{bad', 'utf8');
    expect(loadHostDiscoveryCache(p, (m) => w.push(m))).toEqual({});
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('[host-discovery-cache] load failed');
  });

  it('warns when save path is blocked by a regular file', () => {
    const d = mk();
    const blk = join(d, 'blk');
    writeFileSync(blk, 'x', 'utf8');
    const w: string[] = [];
    saveHostDiscoveryCache(join(blk, 'cache.json'), {}, (m) => w.push(m));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('[host-discovery-cache] save failed');
  });

  it('fingerprints existing files and ignores missing paths quietly', () => {
    const d = mk();
    const ex = join(d, 'cred.json');
    writeFileSync(ex, '{}', 'utf8');
    const w: string[] = [];
    expect(computeCredentialFingerprint([join(d, 'nope.json'), ex], (m) => w.push(m))).toContain(
      ex,
    );
    expect(w).toEqual([]);
  });
  it('round-trips cache through nested directories and rejects invalid version or vendors payload', () => {
    const d = mk();
    const nestedPath = join(d, 'nested', 'deep', 'cache.json');
    const entry = {
      loggedIn: true,
      identity: 'user@example.com',
      plan: 'pro',
      fingerprint: 'fp-1',
      cachedAt: 1_000,
    };
    const w: string[] = [];
    saveHostDiscoveryCache(nestedPath, { claude: entry }, (m) => w.push(m));
    expect(w).toEqual([]);
    expect(loadHostDiscoveryCache(nestedPath, (m) => w.push(m))).toEqual({ claude: entry });

    const badVersion = join(d, 'bad-version.json');
    writeFileSync(
      badVersion,
      JSON.stringify({ version: HOST_DISCOVERY_CACHE_VERSION + 1, vendors: { claude: entry } }),
      'utf8',
    );
    expect(loadHostDiscoveryCache(badVersion, (m) => w.push(m))).toEqual({});

    const nullVendors = join(d, 'null-vendors.json');
    writeFileSync(
      nullVendors,
      JSON.stringify({ version: HOST_DISCOVERY_CACHE_VERSION, vendors: null }),
      'utf8',
    );
    expect(loadHostDiscoveryCache(nullVendors, (m) => w.push(m))).toEqual({});

    const stringVendors = join(d, 'string-vendors.json');
    writeFileSync(
      stringVendors,
      JSON.stringify({ version: HOST_DISCOVERY_CACHE_VERSION, vendors: 'invalid' }),
      'utf8',
    );
    expect(loadHostDiscoveryCache(stringVendors, (m) => w.push(m))).toEqual({});
    expect(w).toEqual([]);
  });

  it('readFreshCachedHostLogin enforces loggedIn and fingerprint matching', () => {
    const loggedIn = {
      loggedIn: true,
      identity: 'user@example.com',
      fingerprint: 'fp-1',
      cachedAt: 1_000,
    };
    const signedOut = {
      loggedIn: false,
      fingerprint: 'fp-1',
      cachedAt: 1_000,
    };
    expect(readFreshCachedHostLogin({ claude: loggedIn }, 'claude', 'fp-1')).toEqual(loggedIn);
    expect(readFreshCachedHostLogin({ claude: loggedIn }, 'claude', undefined)).toEqual(loggedIn);
    expect(readFreshCachedHostLogin({ claude: loggedIn }, 'claude', 'fp-2')).toBeUndefined();
    expect(readFreshCachedHostLogin({ claude: signedOut }, 'claude', 'fp-1')).toBeUndefined();
    expect(readFreshCachedHostLogin({}, 'claude', 'fp-1')).toBeUndefined();
  });

  it('isFreshCachedSignedOut enforces loggedIn=false, fingerprint match, and inclusive TTL boundary', () => {
    const signedOut = {
      loggedIn: false,
      fingerprint: 'fp-1',
      cachedAt: 10_000,
    };
    const loggedIn = {
      loggedIn: true,
      fingerprint: 'fp-1',
      cachedAt: 10_000,
    };
    const atBoundary = signedOut.cachedAt + HOST_DISCOVERY_NEGATIVE_TTL_MS;
    expect(isFreshCachedSignedOut({ claude: signedOut }, 'claude', 'fp-1', atBoundary)).toBe(true);
    expect(isFreshCachedSignedOut({ claude: signedOut }, 'claude', 'fp-1', atBoundary + 1)).toBe(
      false,
    );
    expect(isFreshCachedSignedOut({ claude: signedOut }, 'claude', undefined, atBoundary)).toBe(
      false,
    );
    expect(isFreshCachedSignedOut({ claude: signedOut }, 'claude', 'fp-2', atBoundary)).toBe(false);
    expect(isFreshCachedSignedOut({ claude: loggedIn }, 'claude', 'fp-1', atBoundary)).toBe(false);
  });
});
