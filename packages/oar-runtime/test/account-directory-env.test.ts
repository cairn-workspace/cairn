import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountVendorSignsInOncePerRunner, OAR_RUNNER_ACCOUNT_VENDORS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { primaryStoreDotDirFor } from '../src/harnesses/account-directory-env.js';
import {
  accountDirectoryEnvFor,
  accountDirectoryEnvKeysFor,
  accountDirFor,
  accountEnvFor,
  antigravityOwnStoreDir,
  probeEnvScopeKeyFromEnv,
  vendorHasAccountDirectoryEnv,
} from '../src/harnesses/account-env.js';
import {
  isOarHarnessRuntimeId,
  OAR_CREDENTIAL_STORE_PATCHES,
  OAR_HARNESS_RUNTIME_IDS,
  resolveOarHarnessRuntime,
} from '../src/harnesses/harness-registry.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('OAR-derived account directory environments', () => {
  test('derives Kimi, Qwen, Qoder, and Factory env vars from OAR credentials.stores[].directoryEnv instead of generic XDG', () => {
    const home = makeTempDir('cairn-oar-dir-env-');
    const expected = [
      ['kimi', 'KIMI_CODE_HOME'],
      ['qwen', 'QWEN_HOME'],
      ['qoder', 'QODER_HOME'],
      ['factory', 'FACTORY_HOME_OVERRIDE'],
    ] as const;

    for (const [vendor, envKey] of expected) {
      expect(accountDirectoryEnvFor(vendor)).toBe(envKey);
      expect(vendorHasAccountDirectoryEnv(vendor)).toBe(true);
      expect(accountVendorSignsInOncePerRunner(vendor)).toBe(false);

      const envA = accountEnvFor(home, vendor, 'acct-a');
      const envB = accountEnvFor(home, vendor, 'acct-b');
      const dirA = accountDirFor(home, vendor, 'acct-a');
      const dirB = accountDirFor(home, vendor, 'acct-b');

      expect(envA).toEqual({ [envKey]: dirA });
      expect(envB).toEqual({ [envKey]: dirB });
      expect(envA.XDG_DATA_HOME).toBeUndefined();
      expect(envA.XDG_CONFIG_HOME).toBeUndefined();
      expect(envA.XDG_STATE_HOME).toBeUndefined();
      expect(probeEnvScopeKeyFromEnv(envA, vendor)).toBe(`env:${dirA}`);
      expect(probeEnvScopeKeyFromEnv(envB, vendor)).toBe(`env:${dirB}`);

      writeFileSync(join(dirA, 'marker.txt'), 'only-a');
      expect(existsSync(join(dirB, 'marker.txt'))).toBe(false);
    }
  });

  test('patches Antigravity in one central place in harness-registry and resolves GEMINI_HOME', () => {
    const home = makeTempDir('cairn-oar-agy-patch-');
    expect(OAR_CREDENTIAL_STORE_PATCHES.antigravity).toBeDefined();
    expect(
      OAR_CREDENTIAL_STORE_PATCHES.antigravity?.some((s) => s.directoryEnv === 'GEMINI_HOME'),
    ).toBe(true);
    expect(accountDirectoryEnvFor('antigravity')).toBe('GEMINI_HOME');

    const envA = accountEnvFor(home, 'antigravity', 'acct-a');
    const envB = accountEnvFor(home, 'antigravity', 'acct-b');
    const storeA = antigravityOwnStoreDir(accountDirFor(home, 'antigravity', 'acct-a'));
    const storeB = antigravityOwnStoreDir(accountDirFor(home, 'antigravity', 'acct-b'));

    expect(envA.GEMINI_HOME).toBe(storeA);
    expect(envB.GEMINI_HOME).toBe(storeB);
    expect(envA.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });

  test('every runner account vendor matches its OAR directoryEnv declaration and vendors without one are single-account per computer', () => {
    const home = makeTempDir('cairn-oar-all-vendors-');

    for (const vendor of OAR_RUNNER_ACCOUNT_VENDORS) {
      const stores = isOarHarnessRuntimeId(vendor)
        ? (resolveOarHarnessRuntime(vendor).credentials?.stores ?? [])
        : [];
      const firstDeclared =
        stores.find((store) => typeof store.directoryEnv === 'string' && store.directoryEnv !== '')
          ?.directoryEnv ?? null;

      expect(accountDirectoryEnvFor(vendor), vendor).toBe(firstDeclared);
      expect(vendorHasAccountDirectoryEnv(vendor), vendor).toBe(firstDeclared !== null);

      if (firstDeclared === null) {
        expect(accountDirectoryEnvKeysFor(vendor), vendor).toEqual([]);
        expect(accountVendorSignsInOncePerRunner(vendor), vendor).toBe(true);
        const env = accountEnvFor(home, vendor, 'acct-a');
        expect(env, vendor).toEqual({});
        expect(existsSync(join(accountDirFor(home, vendor, 'acct-a'), 'data')), vendor).toBe(false);
        expect(existsSync(join(accountDirFor(home, vendor, 'acct-a'), 'config')), vendor).toBe(
          false,
        );
      } else {
        expect(accountDirectoryEnvKeysFor(vendor), vendor).toContain(firstDeclared);
        const env = accountEnvFor(home, vendor, 'acct-a');
        expect(env[firstDeclared], vendor).toBeTruthy();
      }
    }

    for (const singleAccountVendor of ['cursor', 'minimax-code', 'doubao'] as const) {
      expect(accountDirectoryEnvFor(singleAccountVendor)).toBeNull();
      expect(accountVendorSignsInOncePerRunner(singleAccountVendor)).toBe(true);
      expect(accountEnvFor(home, singleAccountVendor, 'acct-1')).toEqual({});
    }
  });
});

describe('account-directory-env edge cases and cross-OS probe scope', () => {
  test('returns null/empty/false for unknown vendors and resolves primaryStoreDotDirFor across runtimes', () => {
    expect(accountDirectoryEnvFor('nonexistent-vendor')).toBeNull();
    expect(accountDirectoryEnvKeysFor('nonexistent-vendor')).toEqual([]);
    expect(vendorHasAccountDirectoryEnv('nonexistent-vendor')).toBe(false);
    expect(primaryStoreDotDirFor('nonexistent-vendor')).toBeNull();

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

  test('computes probeEnvScopeKeyFromEnv across undefined, empty, POSIX, and Windows envs', () => {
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
