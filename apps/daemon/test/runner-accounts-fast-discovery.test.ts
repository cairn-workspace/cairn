import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountVendorSignsInOncePerRunner, OAR_RUNNER_ONLY_ACCOUNT_VENDORS } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  isFreshCachedSignedOut,
  loadHostDiscoveryCache,
} from '../src/engine/oar/runner-accounts/host-discovery-cache.js';
import {
  buildAccountsSnapshot,
  detectVendorHostLogin,
  type HostLoginContext,
  probeVendorHostLogin,
  resolveVendorHostLogin,
} from '../src/engine/oar/runner-accounts/host-login.js';
import {
  probeCodebuddyAccountWithTimeout,
  recordSignedOutInCache,
} from '../src/engine/oar/runner-accounts/local-fast-probe.js';
import { probeDevinLocalAuth } from '../src/engine/oar/runner-accounts/probe.js';
import { defaultVendorState } from '../src/engine/oar/runner-accounts/storage.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredVendorState,
} from '../src/engine/oar/runner-accounts/types.js';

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
    RUNNER_ACCOUNT_VENDORS.map((v): [RunnerAccountVendor, RunnerAccountRuntime] => [
      v,
      {
        installation: async () => ({ kind: 'not_found' }),
      },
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
    hostLoginLogged: new Map(),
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

    const accountUsage = vi.fn<NonNullable<RunnerAccountRuntime['accountUsage']>>(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [],
      email: 'remote@example.com',
    }));
    const { ctx } = createContext();
    ctx.runtimes.codex = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/bin/codex',
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        source: 'cli',
        account: { accountId: 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d' },
      }),
      accountUsage,
    };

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
    const slowDoubaoAuth = vi.fn<NonNullable<RunnerAccountRuntime['authStatus']>>(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                kind: 'logged_in',
                source: 'cli',
                account: { accountId: '1014187177031284' },
              }),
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
    };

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
    } = await import('../src/engine/oar/runner-accounts/host-discovery-cache.js');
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
    const authStatus = vi.fn<NonNullable<RunnerAccountRuntime['authStatus']>>(async () => ({
      kind: 'logged_in',
      source: 'cli',
    }));
    const accountUsage = vi.fn<NonNullable<RunnerAccountRuntime['accountUsage']>>(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [],
    }));
    const probeCodebuddyAccount = vi.fn(async () => ({
      kind: 'logged_in' as const,
      account: { nickname: 'xmon' },
    }));
    const { ctx } = createContext({ probeCodebuddyAccount });
    ctx.runtimes.codebuddy = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/bin/codebuddy',
      }),
      authStatus,
      accountUsage,
    };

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
    const { createCachedAccountProber } = await import(
      '../src/engine/machine-oar-runner/capabilities.js'
    );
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

  test('negative cache stops L1 from re-emitting stale codebuddy credentials until the file changes', async () => {
    const fakeHome = makeTempDir('cairn-codebuddy-home-');
    const storageDir = join(fakeHome, '.codebuddy', 'local_storage');
    mkdirSync(storageDir, { recursive: true });
    const credPath = join(storageDir, 'entry_1.info');
    writeFileSync(credPath, JSON.stringify({ userId: 'expired-user' }));

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;

    try {
      let authKind: 'logged_out' | 'logged_in' = 'logged_out';
      const emitted: Array<{ detected: boolean }> = [];
      const { ctx } = createContext({
        probeCodebuddyAccount: async () =>
          authKind === 'logged_in'
            ? { kind: 'logged_in', account: { nickname: 'fresh-user' } }
            : { kind: 'logged_out' },
        onVendorSnapshot: (vendor, data) => {
          if (vendor === 'codebuddy') {
            emitted.push({ detected: data.detected !== undefined });
          }
        },
      });
      ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
      ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
      ctx.runtimes.codebuddy = {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/usr/bin/codebuddy',
        }),
        authStatus: async () =>
          authKind === 'logged_out' ? { kind: 'logged_out', source: 'cli' } : { kind: 'unknown' },
      };

      const snap1 = await buildAccountsSnapshot(ctx);
      expect(snap1.codebuddy?.detected).toBeUndefined();

      emitted.length = 0;
      const snap2 = await buildAccountsSnapshot(ctx);
      expect(snap2.codebuddy?.detected).toBeUndefined();
      expect(emitted.some((e) => e.detected)).toBe(false);

      writeFileSync(credPath, JSON.stringify({ userId: 'fresh-user-updated' }));
      authKind = 'logged_in';
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      try {
        const snap3 = await buildAccountsSnapshot(ctx);
        expect(snap3.codebuddy?.detected).toBeDefined();
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });
});

function writeFakeCodebuddyCli(dir: string, body: string): string {
  const cliPath = join(dir, 'codebuddy');
  writeFileSync(cliPath, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(cliPath, 0o755);
  return cliPath;
}

describe('3-state host probe semantics across all runner account vendors', () => {
  test.skipIf(process.platform === 'win32')(
    'codebuddy transient timeout, crash, and missing account never flip to signedOut or poison cache',
    async () => {
      const fakeHome = makeTempDir('cairn-cb-home-');
      const storageDir = join(fakeHome, '.codebuddy', 'local_storage');
      mkdirSync(storageDir, { recursive: true });
      writeFileSync(join(storageDir, 'entry_1.info'), JSON.stringify({ userId: 'u-123' }));
      const cachePath = join(makeTempDir('cairn-cb-cache-'), 'host-discovery-cache.json');
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        const cliDir = makeTempDir('cairn-cb-cli-');
        const cases = [
          {
            name: 'crash',
            script: 'process.exit(1);',
          },
          {
            name: 'timeout',
            script: 'setTimeout(() => {}, 10_000);',
          },
          {
            name: 'missing-account',
            script: `
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  const i = buf.indexOf('\\n');
  if (i >= 0) {
    const req = JSON.parse(buf.slice(0, i));
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: req.request_id, subtype: 'success', response: {} } }) + '\\n');
  }
});`,
          },
        ];

        for (const item of cases) {
          const itemDir = join(cliDir, item.name);
          mkdirSync(itemDir, { recursive: true });
          const cli = writeFakeCodebuddyCli(itemDir, item.script);
          const { ctx } = createContext({
            probeTimeoutMs: 250,
            hostDiscoveryCachePath: cachePath,
            probeCodebuddyAccount: probeCodebuddyAccountWithTimeout,
          });
          ctx.hostLogins.set('codebuddy', { identity: 'xmon' });
          ctx.hostLoginSeenOut.add('codebuddy');
          ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
          ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
          ctx.runtimes.codebuddy = {
            installation: async () => ({ kind: 'available', via: 'executable', command: cli }),
            authStatus: async () => ({ kind: 'unknown' }),
          };

          const probe = await probeVendorHostLogin(ctx, 'codebuddy', {
            kind: 'available',
            via: 'executable',
            command: cli,
          });
          expect(probe.loggedIn, item.name).toBe(false);
          expect(probe.signedOut, item.name).toBe(false);

          const snap = await buildAccountsSnapshot(ctx);
          expect(ctx.hostLogins.get('codebuddy'), item.name).toEqual({ identity: 'xmon' });
          expect(snap.codebuddy?.detected, item.name).toEqual({ identity: 'xmon' });
          if (existsSync(cachePath)) {
            const disk = loadHostDiscoveryCache(cachePath);
            expect(disk.codebuddy?.loggedIn, item.name).not.toBe(false);
          }
        }
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'codebuddy explicit account:null marks signedOut, evicts hostLogins, and caches negative result',
    async () => {
      const fakeHome = makeTempDir('cairn-cb-out-home-');
      const storageDir = join(fakeHome, '.codebuddy', 'local_storage');
      mkdirSync(storageDir, { recursive: true });
      writeFileSync(join(storageDir, 'entry_1.info'), JSON.stringify({ other: 'value' }));
      const cachePath = join(makeTempDir('cairn-cb-out-cache-'), 'host-discovery-cache.json');
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        const cli = writeFakeCodebuddyCli(
          makeTempDir('cairn-cb-out-cli-'),
          `
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  const i = buf.indexOf('\\n');
  if (i >= 0) {
    const req = JSON.parse(buf.slice(0, i));
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: req.request_id, subtype: 'success', response: { account: null } } }) + '\\n');
  }
});`,
        );
        const { ctx } = createContext({
          probeTimeoutMs: 1_000,
          hostDiscoveryCachePath: cachePath,
          probeCodebuddyAccount: probeCodebuddyAccountWithTimeout,
        });
        ctx.hostLogins.set('codebuddy', { identity: 'xmon' });
        ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
        ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
        ctx.runtimes.codebuddy = {
          installation: async () => ({ kind: 'available', via: 'executable', command: cli }),
          authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
        };

        const probe = await probeVendorHostLogin(ctx, 'codebuddy', {
          kind: 'available',
          via: 'executable',
          command: cli,
        });
        expect(probe.loggedIn).toBe(false);
        expect(probe.signedOut).toBe(true);

        const snap = await buildAccountsSnapshot(ctx);
        expect(ctx.hostLogins.has('codebuddy')).toBe(false);
        expect(snap.codebuddy?.detected).toBeUndefined();
        const disk = loadHostDiscoveryCache(cachePath);
        expect(disk.codebuddy?.loggedIn).toBe(false);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    },
  );

  test('every vendor preserves confirmed hostLogins and skips negative cache on timeout or thrown error', async () => {
    for (const vendor of RUNNER_ACCOUNT_VENDORS.filter((v) =>
      accountVendorSignsInOncePerRunner(v),
    )) {
      const fakeHome = makeTempDir(`cairn-3state-${vendor}-`);
      const prevHome = process.env.HOME;
      const prevXdg = process.env.XDG_DATA_HOME;
      process.env.HOME = fakeHome;
      process.env.XDG_DATA_HOME = join(fakeHome, '.local', 'share');
      try {
        mkdirSync(join(fakeHome, '.codex'), { recursive: true });
        writeFileSync(join(fakeHome, '.codex', 'auth.json'), '{}');
        mkdirSync(join(fakeHome, '.claude'), { recursive: true });
        writeFileSync(join(fakeHome, '.claude', '.credentials.json'), '{}');
        mkdirSync(join(fakeHome, '.codebuddy', 'local_storage'), { recursive: true });
        writeFileSync(join(fakeHome, '.codebuddy', 'local_storage', 'entry_1.info'), '{}');
        mkdirSync(join(fakeHome, '.local', 'share', 'devin'), { recursive: true });
        writeFileSync(join(fakeHome, '.local', 'share', 'devin', 'credentials.toml'), '');
        mkdirSync(join(fakeHome, '.local', 'share', 'opencode'), { recursive: true });
        writeFileSync(join(fakeHome, '.local', 'share', 'opencode', 'auth.json'), '{}');

        for (const mode of ['timeout', 'throw'] as const) {
          const cachePath = join(makeTempDir('cairn-3state-cache-'), 'host-discovery-cache.json');
          const fakeCodebuddyCli =
            vendor === 'codebuddy' && process.platform !== 'win32'
              ? writeFakeCodebuddyCli(
                  makeTempDir('cairn-3state-cb-'),
                  mode === 'timeout' ? 'setTimeout(() => {}, 10_000);' : 'process.exit(1);',
                )
              : '/usr/bin/fake';
          const { ctx } = createContext({
            probeTimeoutMs: 120,
            hostDiscoveryCachePath: cachePath,
            deferSlowDoubao: false,
            ...(vendor === 'codebuddy' && process.platform !== 'win32'
              ? { probeCodebuddyAccount: probeCodebuddyAccountWithTimeout }
              : {}),
            ...(vendor === 'opencode'
              ? {
                  probeOpencodeAuth: vi.fn(async () => {
                    if (mode === 'timeout') {
                      return new Promise<never>(() => {});
                    }
                    throw new Error('opencode crashed');
                  }),
                }
              : {}),
          });
          ctx.hostLogins.set(vendor, { identity: `${vendor}-user` });
          ctx.hostLoginSeenOut.add(vendor);
          ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
          ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
          ctx.runtimes[vendor] = {
            installation: async () => ({
              kind: 'available',
              via: 'executable',
              command: fakeCodebuddyCli,
            }),
            authStatus: async () => {
              if (mode === 'timeout') {
                return new Promise<never>(() => {});
              }
              throw new Error(`${vendor} transient failure`);
            },
          };

          const probe = await probeVendorHostLogin(ctx, vendor, {
            kind: 'available',
            via: 'executable',
            command: fakeCodebuddyCli,
          });
          expect(probe.loggedIn, `${vendor}:${mode}`).toBe(false);
          expect(probe.signedOut, `${vendor}:${mode}`).toBe(false);

          const snap = await buildAccountsSnapshot(ctx);
          expect(ctx.hostLogins.get(vendor), `${vendor}:${mode}`).toEqual({
            identity: `${vendor}-user`,
          });
          expect(snap[vendor]?.detected, `${vendor}:${mode}`).toEqual({
            identity: `${vendor}-user`,
          });
          if (existsSync(cachePath)) {
            const disk = loadHostDiscoveryCache(cachePath);
            expect(disk[vendor]?.loggedIn, `${vendor}:${mode}`).not.toBe(false);
          }

          const coldCachePath = join(
            makeTempDir('cairn-3state-cold-cache-'),
            'host-discovery-cache.json',
          );
          const freshCtx = createContext({
            probeTimeoutMs: 120,
            hostDiscoveryCachePath: coldCachePath,
            deferSlowDoubao: false,
            ...(vendor === 'codebuddy' && process.platform !== 'win32'
              ? { probeCodebuddyAccount: probeCodebuddyAccountWithTimeout }
              : {}),
            ...(vendor === 'opencode'
              ? {
                  probeOpencodeAuth: vi.fn(async () => {
                    if (mode === 'timeout') {
                      return new Promise<never>(() => {});
                    }
                    throw new Error('opencode crashed');
                  }),
                }
              : {}),
          }).ctx;
          freshCtx.hostLoginSeenOut.add(vendor);
          freshCtx.detectHostLogin = (v, i) => detectVendorHostLogin(freshCtx, v, i);
          freshCtx.hostLoginOf = (v, host) => resolveVendorHostLogin(freshCtx, v, host);
          freshCtx.runtimes[vendor] = ctx.runtimes[vendor];
          await buildAccountsSnapshot(freshCtx);
          expect(freshCtx.hostLoginSeenOut.has(vendor), `${vendor}:${mode}:seenOut`).toBe(false);
          if (vendor !== 'claude') {
            expect(freshCtx.hostLogins.has(vendor), `${vendor}:${mode}:cold`).toBe(false);
          }
          if (existsSync(coldCachePath)) {
            const disk = loadHostDiscoveryCache(coldCachePath);
            expect(disk[vendor]?.loggedIn, `${vendor}:${mode}:cold`).not.toBe(false);
          }
        }
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdg;
      }
    }
  });

  test('every vendor evicts hostLogins on explicit logged_out and CLI-only vendors never store negative cache', async () => {
    const fakeHome = makeTempDir('cairn-explicit-out-');
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_DATA_HOME;
    process.env.HOME = fakeHome;
    process.env.XDG_DATA_HOME = join(fakeHome, '.local', 'share');
    try {
      for (const vendor of RUNNER_ACCOUNT_VENDORS.filter((v) =>
        accountVendorSignsInOncePerRunner(v),
      )) {
        const cachePath = join(makeTempDir('cairn-out-cache-'), 'host-discovery-cache.json');
        const { ctx } = createContext({
          probeTimeoutMs: 500,
          hostDiscoveryCachePath: cachePath,
          deferSlowDoubao: false,
        });
        ctx.hostLogins.set(vendor, { identity: `${vendor}-user` });
        ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
        ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
        ctx.runtimes[vendor] = {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/bin/fake',
          }),
          authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
        };

        const snap = await buildAccountsSnapshot(ctx);
        expect(ctx.hostLogins.has(vendor), vendor).toBe(false);
        expect(snap[vendor]?.detected, vendor).toBeUndefined();
        if (existsSync(cachePath)) {
          const disk = loadHostDiscoveryCache(cachePath);
          expect(disk[vendor]?.loggedIn, vendor).not.toBe(false);
        }
      }

      const cliOnlyCache: Partial<
        Record<RunnerAccountVendor, { loggedIn: boolean; fingerprint: string; cachedAt: number }>
      > = {
        doubao: { loggedIn: true, fingerprint: 'cli', cachedAt: Date.now() },
      };
      expect(
        isFreshCachedSignedOut(
          { doubao: { loggedIn: false, fingerprint: 'cli', cachedAt: Date.now() } },
          'doubao',
          undefined,
        ),
      ).toBe(false);
      const changed = recordSignedOutInCache({
        diskCache: cliOnlyCache,
        vendor: 'doubao',
        platform: 'darwin',
      });
      expect(changed).toBe(true);
      expect(cliOnlyCache.doubao).toBeUndefined();

      const devinUnreadableDir = join(fakeHome, '.local', 'share', 'devin', 'credentials.toml');
      mkdirSync(devinUnreadableDir, { recursive: true });
      const devinRes = probeDevinLocalAuth({
        HOME: fakeHome,
        XDG_DATA_HOME: join(fakeHome, '.local', 'share'),
      });
      expect(devinRes.kind).toBe('unknown');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
    }
  });

  test('runner-only vendors preserve confirmed hostLogins on installation timeout while omitting unavailable or cold-start slots', async () => {
    for (const vendor of OAR_RUNNER_ONLY_ACCOUNT_VENDORS) {
      for (const deferSlowDoubao of [true, false]) {
        const cachePath = join(makeTempDir('cairn-ro-cache-'), 'host-discovery-cache.json');
        const notifyChange = vi.fn();
        const emitted: Array<{ detected: unknown }> = [];
        const { ctx } = createContext({
          probeTimeoutMs: 120,
          hostDiscoveryCachePath: cachePath,
          deferSlowDoubao,
          notifyChange,
          onVendorSnapshot: (v, data) => {
            if (v === vendor) emitted.push({ detected: data.detected });
          },
        });
        ctx.hostLogins.set(vendor, { identity: `${vendor}-user` });
        ctx.hostLoginSeenOut.add(vendor);
        ctx.detectHostLogin = (v, i) => detectVendorHostLogin(ctx, v, i);
        ctx.hostLoginOf = (v, host) => resolveVendorHostLogin(ctx, v, host);
        ctx.runtimes[vendor] = {
          installation: () => new Promise<never>(() => {}),
        };

        const snap = await buildAccountsSnapshot(ctx);
        expect(snap[vendor]?.detected, `${vendor}:defer=${deferSlowDoubao}`).toEqual({
          identity: `${vendor}-user`,
        });
        expect(ctx.hostLogins.get(vendor), `${vendor}:defer=${deferSlowDoubao}`).toEqual({
          identity: `${vendor}-user`,
        });
        expect(emitted.at(-1)?.detected, `${vendor}:defer=${deferSlowDoubao}`).toEqual({
          identity: `${vendor}-user`,
        });
        await Promise.resolve();
        expect(
          notifyChange,
          `${vendor}:defer=${deferSlowDoubao}:notifyChange`,
        ).not.toHaveBeenCalled();
        if (existsSync(cachePath)) {
          const disk = loadHostDiscoveryCache(cachePath);
          expect(disk[vendor]?.loggedIn, `${vendor}:defer=${deferSlowDoubao}`).not.toBe(false);
        }
      }

      const coldTimeout = createContext({ probeTimeoutMs: 120 });
      coldTimeout.runtimes[vendor] = {
        installation: () => new Promise<never>(() => {}),
      };
      const coldSnap = await buildAccountsSnapshot(coldTimeout.ctx);
      expect(coldSnap[vendor], `${vendor}:cold-timeout`).toBeUndefined();

      const notFound = createContext({ probeTimeoutMs: 120 });
      notFound.runtimes[vendor] = {
        installation: async () => ({ kind: 'not_found' }),
      };
      const notFoundSnap = await buildAccountsSnapshot(notFound.ctx);
      expect(notFoundSnap[vendor], `${vendor}:not-found`).toBeUndefined();
    }
  });
});
