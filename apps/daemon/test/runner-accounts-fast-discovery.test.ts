import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  buildAccountsSnapshot,
  detectVendorHostLogin,
  type HostLoginContext,
  probeVendorHostLogin,
  resolveVendorHostLogin,
} from '../src/runtime/oar/runner-accounts/host-login.js';
import { defaultVendorState } from '../src/runtime/oar/runner-accounts/storage.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredVendorState,
} from '../src/runtime/oar/runner-accounts/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createContext(overrides: Partial<HostLoginContext> = {}) {
  const home = makeTempDir('cairn-fast-disc-');
  const vendors = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [v, defaultVendorState()]),
  ) as Record<RunnerAccountVendor, StoredVendorState>;
  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [
      v,
      {
        installation: async () => ({ kind: 'not_found' }),
      } as unknown as RunnerAccountRuntime,
    ]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;

  const ctx: HostLoginContext = {
    home,
    disableHostProbes: false,
    platform: 'darwin',
    probeTimeoutMs: 2_000,
    usageProbeTimeoutMs: 2_000,
    log: undefined,
    runtimes,
    probeOpencodeAuth: vi.fn(async () => ({ kind: 'logged_out' as const })),
    vendors,
    hostLogins: new Map(),
    hostLoginRetries: new Set(),
    hostLoginRetryAttempts: new Map(),
    hostLoginRetryExhausted: new Set(),
    hostLoginRetryTimers: new Map(),
    hostLoginSeenOut: new Set(),
    hostMigrated: new Set(),
    listVendorAccounts: (v) =>
      ctx.vendors[v].order.map((id) => ctx.vendors[v].accounts[id]).filter((m) => m !== undefined),
    setActive: () => false,
    resetAccountProbeCache: () => {},
    probeAccount: async () => {
      throw new Error('unexpected probeAccount');
    },
    deduplicateVendorAccounts: (_v, entries) => entries,
    adoptAccountAsSystemLogin: () => {},
    migrateCopiesToSystemLogin: async () => {},
    probeHostLogin: async (v, i, a) => probeVendorHostLogin(ctx, v, i, a),
    detectHostLogin: async () => null,
    hostLoginOf: (_v, host) => (host.loggedIn ? { identity: host.identity } : null),
    saveState: () => {},
    notifyChange: () => {},
    ...overrides,
  };
  return { ctx, home, runtimes };
}

describe('three-layer fast host discovery', () => {
  test('codex resolves email from local auth.json JWT without calling online accountUsage', async () => {
    const fakeHome = makeTempDir('cairn-codex-home-');
    const codexDir = join(fakeHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d',
          id_token: makeJwt({
            email: 'codex-user@example.com',
            'https://api.openai.com/auth': {
              chatgpt_account_id: 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d',
              chatgpt_plan_type: 'pro',
            },
          }),
        },
      }),
    );

    const accountUsage = vi.fn(async () => ({ email: 'remote@example.com' }));
    const { ctx } = createContext();
    ctx.runtimes.codex = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/bin/codex',
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        account: { accountId: 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d' },
      }),
      accountUsage,
    } as unknown as RunnerAccountRuntime;

    const res = await probeVendorHostLogin(
      ctx,
      'codex',
      { kind: 'available', via: 'executable', command: '/usr/bin/codex' },
      { env: { HOME: fakeHome }, scopeKey: 'test-codex' },
    );

    expect(res.loggedIn).toBe(true);
    expect(res.identity).toBe('codex-user@example.com');
    expect(accountUsage).not.toHaveBeenCalled();
  });

  test('slow doubao authStatus does not block first-screen buildAccountsSnapshot', async () => {
    const { ctx } = createContext();
    const slowDoubaoAuth = vi.fn(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () => resolve({ kind: 'logged_in', account: { accountId: '1014187177031284' } }),
            4_000,
          );
        }),
    );
    ctx.runtimes.doubao = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/bin/doubao',
      }),
      authStatus: slowDoubaoAuth,
    } as unknown as RunnerAccountRuntime;

    const startedAt = Date.now();
    const snapshot = await buildAccountsSnapshot(ctx);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(800);
    expect(snapshot.doubao?.canSignIn).toBe(false);
  });

  test('L0 disk cache hydrates confirmed host login and invalidates when credential file changes', async () => {
    const fakeHome = makeTempDir('cairn-l0-home-');
    const codexDir = join(fakeHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const authPath = join(codexDir, 'auth.json');
    writeFileSync(
      authPath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'acct-1',
          id_token: makeJwt({ email: 'cached@example.com' }),
        },
      }),
    );
    const {
      saveHostDiscoveryCache,
      loadHostDiscoveryCache,
      computeCredentialFingerprint,
      readFreshCachedHostLogin,
    } = await import('../src/runtime/oar/runner-accounts/host-discovery-cache.js');
    const cacheFile = join(makeTempDir('cairn-l0-cache-'), 'host-discovery-cache.json');
    const fp1 = computeCredentialFingerprint([authPath]);
    expect(fp1).toBeDefined();
    saveHostDiscoveryCache(cacheFile, {
      codex: {
        loggedIn: true,
        identity: 'cached@example.com',
        fingerprint: fp1!,
        cachedAt: Date.now(),
      },
    });
    const loaded = loadHostDiscoveryCache(cacheFile);
    expect(readFreshCachedHostLogin(loaded, 'codex', fp1)?.identity).toBe('cached@example.com');

    writeFileSync(
      authPath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'acct-2',
          id_token: makeJwt({ email: 'updated@example.com' }),
        },
      }),
    );
    const fp2 = computeCredentialFingerprint([authPath]);
    expect(fp2).not.toBe(fp1);
    expect(readFreshCachedHostLogin(loaded, 'codex', fp2)).toBeUndefined();
  });

  test('codebuddy uses single initialize probe when probeCodebuddyAccount is provided', async () => {
    const authStatus = vi.fn(async () => ({ kind: 'logged_in' }));
    const accountUsage = vi.fn(async () => ({}));
    const probeCodebuddyAccount = vi.fn(async () => ({ nickname: 'xmon' }));
    const { ctx } = createContext({ probeCodebuddyAccount });
    ctx.runtimes.codebuddy = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/bin/codebuddy',
      }),
      authStatus,
      accountUsage,
    } as unknown as RunnerAccountRuntime;

    const res = await probeVendorHostLogin(ctx, 'codebuddy', {
      kind: 'available',
      via: 'executable',
      command: '/usr/bin/codebuddy',
    });

    expect(res.loggedIn).toBe(true);
    expect(res.identity).toBe('xmon');
    expect(probeCodebuddyAccount).toHaveBeenCalledTimes(1);
    expect(authStatus).not.toHaveBeenCalled();
    expect(accountUsage).not.toHaveBeenCalled();
  });

  test('createCachedAccountProber omits accounts when snapshot exceeds grace and cache is empty', async () => {
    const { createCachedAccountProber } = await import('../src/machine-oar-runner/capabilities.js');
    let resolveSnap: (v: Record<string, never>) => void = () => {};
    const prober = createCachedAccountProber({
      snapshot: () =>
        new Promise((resolve) => {
          resolveSnap = resolve;
        }),
      cachedSnapshot: () => ({}),
      withGrace: async () => undefined,
    });
    const result = await prober.probe();
    expect(result).toBeUndefined();
    resolveSnap({});
  });

  test('negative cache stops L1 from re-emitting stale devin credentials until the file changes', async () => {
    const fakeHome = makeTempDir('cairn-devin-home-');
    const devinDir = join(fakeHome, '.local', 'share', 'devin');
    mkdirSync(devinDir, { recursive: true });
    const credPath = join(devinDir, 'credentials.toml');
    writeFileSync(credPath, 'windsurf_api_key = "expired-key"\n');

    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_DATA_HOME;
    process.env.HOME = fakeHome;
    process.env.XDG_DATA_HOME = join(fakeHome, '.local', 'share');

    try {
      let authKind: 'logged_out' | 'logged_in' = 'logged_out';
      const emitted: Array<{ detected: boolean }> = [];
      const { ctx } = createContext({
        onVendorSnapshot: (vendor, data) => {
          if (vendor === 'devin') {
            emitted.push({ detected: data.detected !== undefined });
          }
        },
      });
      ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
      ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
      ctx.runtimes.devin = {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/usr/bin/devin',
        }),
        authStatus: async () => ({ kind: authKind }),
      } as unknown as RunnerAccountRuntime;

      const snap1 = await buildAccountsSnapshot(ctx);
      expect(snap1.devin?.detected).toBeUndefined();

      emitted.length = 0;
      const snap2 = await buildAccountsSnapshot(ctx);
      expect(snap2.devin?.detected).toBeUndefined();
      expect(emitted.some((e) => e.detected)).toBe(false);

      writeFileSync(credPath, 'windsurf_api_key = "fresh-valid-key-longer"\n');
      authKind = 'logged_in';
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      try {
        const snap3 = await buildAccountsSnapshot(ctx);
        expect(snap3.devin?.detected).toBeDefined();
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
    }
  });
});
