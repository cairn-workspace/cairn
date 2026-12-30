import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountDirFor, antigravityOwnStoreDir } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  adoptVendorAccountAsSystemLogin,
  detectVendorHostLogin,
  migrateVendorCopiesToSystemLogin,
} from '../src/runtime/oar/runner-accounts/host-login.js';
import { hydrateFastHostLogins } from '../src/runtime/oar/runner-accounts/local-fast-probe.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
} from '../src/runtime/oar/runner-accounts/types.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NO_INST: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
const allRuntimes = (overrides: Partial<Record<string, RunnerAccountRuntime>>) =>
  Object.fromEntries(RUNNER_ACCOUNT_VENDORS.map((v) => [v, overrides[v] ?? NO_INST]));

describe('Antigravity and directory_isolated host decoupling (#7836)', () => {
  test('skips background host-login detection and fast hydration for directory_isolated harnesses', async () => {
    const home = tmp('cairn-7836-bg-');
    const authStatus = vi.fn(async () => ({
      kind: 'logged_in' as const,
      source: 'mock',
      account: { email: 'host@example.com' },
    }));
    const mgr = new RunnerAccountsManager({
      home,
      platform: 'linux',
      runtimes: allRuntimes({
        antigravity: {
          installation: async () => ({ kind: 'available', via: 'executable', command: 'agy' }),
          authStatus,
        },
      }),
    });
    const snap = await mgr.snapshot();
    expect(snap.antigravity?.detected).toBeUndefined();
    expect(authStatus).not.toHaveBeenCalled();

    const hostLogins = new Map();
    hydrateFastHostLogins({
      platform: 'linux',
      diskCache: {
        antigravity: {
          loggedIn: true,
          identity: 'h@e.com',
          fingerprint: 'cli',
          cachedAt: Date.now(),
        },
        claude: { loggedIn: true, identity: 'c@e.com', fingerprint: 'cli', cachedAt: Date.now() },
        codebuddy: {
          loggedIn: true,
          identity: 'cb@e.com',
          fingerprint: 'cli',
          cachedAt: Date.now(),
        },
      },
      hostLogins,
      getVendorOrderLength: () => 0,
      getActiveAccountId: () => null,
      canSignIn: () => true,
      persistConfirmed: vi.fn(),
    });
    expect(hostLogins.has('antigravity')).toBe(false);
    expect(hostLogins.has('claude')).toBe(false);
    expect(hostLogins.has('codebuddy')).toBe(true);
  });

  test('never adopts directory_isolated accounts into system:true or deletes their isolated dirs', async () => {
    const home = tmp('cairn-7836-adopt-');
    const tokenDir = join(
      antigravityOwnStoreDir(accountDirFor(home, 'antigravity', 'acct_1')),
      'antigravity-cli',
    );
    mkdirSync(tokenDir, { recursive: true });
    const tokenPath = join(tokenDir, 'antigravity-oauth-token');
    writeFileSync(tokenPath, JSON.stringify({ email: 'keep@example.com' }), 'utf8');

    const vendors: Record<
      string,
      {
        activeAccountId: string | null;
        order: string[];
        accounts: Record<string, { id: string; label: string; paused: boolean; system?: true }>;
      }
    > = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, { activeAccountId: null, order: [], accounts: {} }]),
    );
    vendors.antigravity = {
      activeAccountId: 'acct_1',
      order: ['acct_1'],
      accounts: { acct_1: { id: 'acct_1', label: 'keep@example.com', paused: false } },
    };
    const ctx = {
      home,
      disableHostProbes: false,
      platform: 'linux' as const,
      probeTimeoutMs: 1000,
      usageProbeTimeoutMs: 1000,
      runtimes: allRuntimes({}),
      probeOpencodeAuth: vi.fn(),
      vendors,
      hostLogins: new Map(),
      hostLoginRetries: new Set(),
      hostLoginRetryAttempts: new Map(),
      hostLoginRetryExhausted: new Set(),
      hostLoginRetryTimers: new Map(),
      hostLoginSeenOut: new Set(),
      hostLoginLogged: new Map(),
      hostMigrated: new Set(),
      listVendorAccounts: (v: 'antigravity') => Object.values(vendors[v]?.accounts ?? {}),
      setActive: vi.fn(() => true),
      resetAccountProbeCache: vi.fn(),
      probeAccount: vi.fn(),
      deduplicateVendorAccounts: (_v: 'antigravity', e: readonly unknown[]) => e,
      adoptAccountAsSystemLogin: vi.fn(),
      migrateCopiesToSystemLogin: vi.fn(),
      probeHostLogin: vi.fn(async () => ({ loggedIn: true, identity: 'host@example.com' })),
      detectHostLogin: vi.fn(async () => null),
      hostLoginOf: vi.fn(() => ({ identity: 'host@example.com' })),
      saveState: vi.fn(),
      notifyChange: vi.fn(),
    } as never;

    adoptVendorAccountAsSystemLogin(ctx, 'antigravity', 'acct_1');
    await migrateVendorCopiesToSystemLogin(ctx, 'antigravity', { kind: 'available' });
    expect(await detectVendorHostLogin(ctx, 'antigravity', { kind: 'available' })).toBeNull();
    expect(vendors.antigravity?.accounts.acct_1?.system).toBeUndefined();
    expect(existsSync(tokenPath)).toBe(true);
  });

  test('one-shot import copies host token into isolated store without system:true and decouples host logout and Cairn removal', async () => {
    const hostHome = tmp('cairn-7836-host-');
    const cairnHome = join(hostHome, '.cairn');
    mkdirSync(join(hostHome, '.gemini', 'antigravity-cli'), { recursive: true });
    mkdirSync(cairnHome, { recursive: true });
    const hostTokenPath = join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const hostTokenJson = JSON.stringify({ email: 'alice@example.com', access_token: 'tok-alice' });
    writeFileSync(hostTokenPath, hostTokenJson, 'utf8');

    const logoutSpy = vi.fn(async () => ({ kind: 'logged_out' as const }));
    const agyRuntime: RunnerAccountRuntime = {
      installation: async () => ({ kind: 'available', via: 'executable', command: 'agy' }),
      authStatus: vi.fn(
        async (_i: unknown, opts?: { env?: Readonly<Record<string, string | null>> }) => {
          const tf = join(
            opts?.env?.GEMINI_HOME ?? join(hostHome, '.gemini'),
            'antigravity-cli',
            'antigravity-oauth-token',
          );
          if (!existsSync(tf)) return { kind: 'logged_out' as const, source: 'mock' };
          const parsed = JSON.parse(readFileSync(tf, 'utf8')) as { email?: string };
          return { kind: 'logged_in' as const, source: 'mock', account: { email: parsed.email } };
        },
      ),
      logout: logoutSpy,
    };

    const prevHome = process.env.HOME;
    process.env.HOME = hostHome;
    try {
      const mgr = new RunnerAccountsManager({
        home: cairnHome,
        platform: 'linux',
        hostHome,
        runtimes: allRuntimes({ antigravity: agyRuntime }),
      });

      const importedId = await mgr.importHostLogin('antigravity');
      expect(importedId).toBeTruthy();
      expect(mgr.listVendorAccounts('antigravity')[0]?.system).toBeUndefined();
      const isoToken = join(
        antigravityOwnStoreDir(accountDirFor(cairnHome, 'antigravity', importedId!)),
        'antigravity-cli',
        'antigravity-oauth-token',
      );
      expect(readFileSync(isoToken, 'utf8')).toBe(hostTokenJson);
      expect(
        mgr.resolveLaunchEnv('antigravity', importedId!)?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
      ).toBe('1');

      rmSync(hostTokenPath, { force: true });
      const snapAfterHostLogout = await mgr.snapshot();
      expect(snapAfterHostLogout.antigravity?.accounts[0]?.state).toBe('signed-in');
      expect(snapAfterHostLogout.antigravity?.accounts[0]?.hostLogin).toBeUndefined();

      const bobJson = JSON.stringify({ email: 'bob@example.com', access_token: 'tok-bob' });
      writeFileSync(hostTokenPath, bobJson, 'utf8');
      await mgr.deleteAccount('antigravity', importedId!, { everywhere: true });
      expect(existsSync(isoToken)).toBe(false);
      expect(readFileSync(hostTokenPath, 'utf8')).toBe(bobJson);
      expect(logoutSpy).not.toHaveBeenCalled();
    } finally {
      process.env.HOME = prevHome;
    }
  });
});
