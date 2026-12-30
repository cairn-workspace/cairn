import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  accountDirFor,
  accountEnvFor,
  accountProbeEnvFor,
  antigravityOwnStoreDir,
} from '../src/harnesses/account-env.js';
import {
  probeAntigravityLocalEmail,
  readAntigravityHostTokenPayload,
} from '../src/harnesses/credentials.js';
import {
  OAR_CREDENTIAL_STORE_PATCHES,
  resolveOarHarnessRuntime,
} from '../src/harnesses/harness-registry.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Antigravity account store isolation (#7836)', () => {
  test('removes keychain fallback from Antigravity per-account credential stores', () => {
    const stores = OAR_CREDENTIAL_STORE_PATCHES.antigravity ?? [];
    expect(stores.length).toBe(1);
    expect(stores.some((s) => s.kind === 'keychain')).toBe(false);
    expect(stores[0]).toMatchObject({
      kind: 'file',
      directoryEnv: 'GEMINI_HOME',
      path: 'antigravity-cli/antigravity-oauth-token',
    });
    const rt = resolveOarHarnessRuntime('antigravity');
    expect(rt.credentials?.stores?.some((s) => s.kind === 'keychain')).toBe(false);
  });

  test('never symlinks auth-bearing host ~/.gemini/antigravity, cleans legacy symlink, preserves skills and isolated token, and enforces AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1', () => {
    const hostHome = makeTempDir('cairn-agy-host-');
    const cairnHome = join(hostHome, '.cairn');
    mkdirSync(cairnHome, { recursive: true });
    const hostAntigravityDir = join(hostHome, '.gemini', 'antigravity');
    const hostSkillsDir = join(hostHome, '.gemini', 'skills');
    mkdirSync(hostAntigravityDir, { recursive: true });
    mkdirSync(hostSkillsDir, { recursive: true });
    writeFileSync(join(hostAntigravityDir, 'auth.json'), '{"secret":"host"}', 'utf8');

    const acctDir = accountDirFor(cairnHome, 'antigravity', 'acct_iso');
    const store = antigravityOwnStoreDir(acctDir);
    mkdirSync(join(store, 'antigravity-cli'), { recursive: true });
    const tokenPath = join(store, 'antigravity-cli', 'antigravity-oauth-token');
    writeFileSync(tokenPath, JSON.stringify({ email: 'isolated@example.com' }), 'utf8');
    symlinkSync(hostAntigravityDir, join(store, 'antigravity'), 'dir');

    const env = accountEnvFor(cairnHome, 'antigravity', 'acct_iso', { hostHome });
    const probeEnv = accountProbeEnvFor(cairnHome, 'antigravity', 'acct_iso', { hostHome });

    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(probeEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
    expect(env.GEMINI_HOME).toBe(store);
    expect(existsSync(join(store, 'antigravity'))).toBe(false);
    expect(existsSync(join(hostAntigravityDir, 'auth.json'))).toBe(true);
    expect(lstatSync(join(store, 'skills')).isSymbolicLink()).toBe(true);
    expect(readFileSync(tokenPath, 'utf8')).toContain('isolated@example.com');
  });

  test('blocks macOS Keychain fallback when AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 while explicit host token reader supports one-shot keychain import', () => {
    const isolatedHome = makeTempDir('cairn-agy-iso-home-');
    const readKeychain = vi.fn((service: string, account: string) =>
      service === 'gemini' && account === 'antigravity-unified'
        ? JSON.stringify({ email: 'host@example.com', access_token: 'tok-host' })
        : undefined,
    );

    const emailIsolated = probeAntigravityLocalEmail(
      {
        HOME: isolatedHome,
        GEMINI_HOME: join(isolatedHome, '.gemini'),
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      },
      { platform: 'darwin', readMacKeychainSecret: readKeychain },
    );
    expect(emailIsolated).toBeUndefined();
    expect(readKeychain).not.toHaveBeenCalled();

    const imported = readAntigravityHostTokenPayload(
      { HOME: isolatedHome },
      { platform: 'darwin', allowDefaultKeychain: true, readMacKeychainSecret: readKeychain },
    );
    expect(imported).toEqual({
      raw: JSON.stringify({ email: 'host@example.com', access_token: 'tok-host' }),
      email: 'host@example.com',
    });
    expect(readKeychain).toHaveBeenCalled();
  });
});
