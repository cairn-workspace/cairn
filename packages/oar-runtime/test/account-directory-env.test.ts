import { describe, expect, it } from 'vitest';
import {
  accountDirectoryEnvFor,
  accountDirectoryEnvKeysFor,
  primaryStoreDotDirFor,
  probeEnvScopeKeyFromEnv,
  vendorHasAccountDirectoryEnv,
  XDG_DIRECTORY_ENVS,
} from '../src/harnesses/account-directory-env.js';
import {
  OAR_HARNESS_RUNTIME_IDS,
  resolveOarHarnessRuntime,
} from '../src/harnesses/harness-registry.js';

describe('account-directory-env', () => {
  it('returns null/empty/false for unknown vendors', () => {
    expect(accountDirectoryEnvFor('nonexistent-vendor')).toBeNull();
    expect(accountDirectoryEnvKeysFor('nonexistent-vendor')).toEqual([]);
    expect(vendorHasAccountDirectoryEnv('nonexistent-vendor')).toBe(false);
    expect(primaryStoreDotDirFor('nonexistent-vendor')).toBeNull();
  });

  it('derives declared directory env keys and expands XDG keys without duplicates', () => {
    let sawDeclared = false;
    for (const runtimeId of OAR_HARNESS_RUNTIME_IDS) {
      const stores = (resolveOarHarnessRuntime(runtimeId).credentials?.stores ?? []).filter(
        (store) => typeof store.directoryEnv === 'string' && store.directoryEnv.trim() !== '',
      );
      const primary = accountDirectoryEnvFor(runtimeId);
      const keys = accountDirectoryEnvKeysFor(runtimeId);
      expect(vendorHasAccountDirectoryEnv(runtimeId)).toBe(primary !== null);
      expect(new Set(keys).size).toBe(keys.length);
      if (stores.length === 0) {
        expect(primary).toBeNull();
        expect(keys).toEqual([]);
      } else {
        sawDeclared = true;
        expect(primary).toBe(stores[0]?.directoryEnv?.trim());
        const usesXdg = stores.some((store) =>
          XDG_DIRECTORY_ENVS.has(store.directoryEnv?.trim() ?? ''),
        );
        if (usesXdg) {
          expect(keys).toContain('XDG_DATA_HOME');
          expect(keys).toContain('XDG_STATE_HOME');
          expect(keys).toContain('XDG_CONFIG_HOME');
        } else if (primary) {
          expect(keys).toContain(primary);
        }
      }
    }
    expect(sawDeclared).toBe(true);
  });

  it('resolves primaryStoreDotDirFor across registered runtimes', () => {
    let sawDotDir = false;
    for (const runtimeId of OAR_HARNESS_RUNTIME_IDS) {
      const dotDir = primaryStoreDotDirFor(runtimeId);
      if (dotDir !== null) {
        sawDotDir = true;
        expect(dotDir.hostDotDir.trim().length).toBeGreaterThan(0);
        expect(dotDir.hostDotDir).not.toBe('.');
        expect(typeof dotDir.nestedUnderAccountDir).toBe('boolean');
      }
    }
    expect(sawDotDir).toBe(true);
  });

  it('computes probeEnvScopeKeyFromEnv across undefined, empty, POSIX, and Windows envs', () => {
    expect(probeEnvScopeKeyFromEnv(undefined)).toBeUndefined();
    expect(probeEnvScopeKeyFromEnv({})).toBe('env:custom');

    const vendorWithEnv = OAR_HARNESS_RUNTIME_IDS.find(
      (id) => accountDirectoryEnvKeysFor(id).length > 0,
    );
    expect(vendorWithEnv).toBeDefined();
    if (!vendorWithEnv) throw new Error('expected vendor with directory env');
    const key = accountDirectoryEnvKeysFor(vendorWithEnv)[0];
    expect(key).toBeDefined();
    if (!key) throw new Error('expected directory env key');

    expect(probeEnvScopeKeyFromEnv({ [key]: '/tmp/profile-a' }, vendorWithEnv, 'linux')).toBe(
      'env:/tmp/profile-a',
    );
    expect(
      probeEnvScopeKeyFromEnv({ [key.toLowerCase()]: 'C:\\profiles\\a' }, vendorWithEnv, 'win32'),
    ).toBe('env:C:\\profiles\\a');
    expect(
      probeEnvScopeKeyFromEnv({ [key.toLowerCase()]: '/tmp/lower' }, vendorWithEnv, 'linux'),
    ).toBe('env:custom');
    expect(probeEnvScopeKeyFromEnv({ [key]: '/tmp/global-match' }, undefined, 'darwin')).toBe(
      'env:/tmp/global-match',
    );
  });
});
