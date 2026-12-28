import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  adoptVendorAccountAsSystemLogin,
  detectVendorHostLogin,
  type HostLoginContext,
  migrateVendorCopiesToSystemLogin,
  probeVendorHostLogin,
  resolveVendorHostLogin,
} from '../src/runtime/oar/runner-accounts/host-login.js';
import { defaultVendorState } from '../src/runtime/oar/runner-accounts/storage.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from '../src/runtime/oar/runner-accounts/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createContext(overrides: Partial<HostLoginContext> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-host-login-'));
  tempDirs.push(home);
  const vendors = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, defaultVendorState()]),
  ) as Record<RunnerAccountVendor, StoredVendorState>;
  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, {} as RunnerAccountRuntime]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
  const saveState = vi.fn();
  const notifyChange = vi.fn();
  const resetAccountProbeCache = vi.fn();
  const adoptAccountAsSystemLogin = vi.fn();
  const probeHostLogin = vi.fn<HostLoginContext['probeHostLogin']>(async () => ({
    loggedIn: false,
  }));

  const ctx: HostLoginContext = {
    home,
    disableHostProbes: false,
    platform: 'linux',
    probeTimeoutMs: 1_000,
    usageProbeTimeoutMs: 1_000,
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
    listVendorAccounts: (vendor) =>
      ctx.vendors[vendor].order
        .map((id) => ctx.vendors[vendor].accounts[id])
        .filter((meta): meta is StoredAccountMeta => meta !== undefined),
    setActive: vi.fn(() => true),
    resetAccountProbeCache,
    probeAccount: vi.fn(),
    deduplicateVendorAccounts: (_vendor, entries) => entries,
    adoptAccountAsSystemLogin,
    migrateCopiesToSystemLogin: vi.fn(async () => {}),
    probeHostLogin,
    detectHostLogin: vi.fn(async () => null),
    hostLoginOf: (vendor, host) => resolveVendorHostLogin(ctx, vendor, host),
    saveState,
    notifyChange,
    ...overrides,
  };
  return {
    ctx,
    home,
    saveState,
    notifyChange,
    resetAccountProbeCache,
    adoptAccountAsSystemLogin,
    probeHostLogin,
  };
}

describe('runner-accounts/host-login', () => {
  test('adoptVendorAccountAsSystemLogin marks account system, removes isolated dir, and notifies', () => {
    const { ctx, home, saveState, notifyChange, resetAccountProbeCache } = createContext();
    const accountDir = join(home, 'accounts', 'cursor', 'acc-1');
    mkdirSync(accountDir, { recursive: true });
    writeFileSync(join(accountDir, 'cred.json'), '{}');
    ctx.vendors.cursor = {
      activeAccountId: 'acc-1',
      order: ['acc-1'],
      accounts: {
        'acc-1': { id: 'acc-1', label: 'Alice', paused: false, lastIdentity: 'alice@example.com' },
      },
    };

    adoptVendorAccountAsSystemLogin(ctx, 'cursor', 'missing');
    expect(saveState).not.toHaveBeenCalled();

    adoptVendorAccountAsSystemLogin(ctx, 'cursor', 'acc-1');
    expect(ctx.vendors.cursor.accounts['acc-1']?.system).toBe(true);
    expect(existsSync(accountDir)).toBe(false);
    expect(resetAccountProbeCache).toHaveBeenCalledWith('cursor', 'acc-1');
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(notifyChange).toHaveBeenCalledTimes(1);
  });

  test('migrateVendorCopiesToSystemLogin never adopts isolated copies into system logins or deletes their dirs', async () => {
    const { ctx, home, adoptAccountAsSystemLogin, probeHostLogin } = createContext();
    const copyDir = join(home, 'accounts', 'claude', 'copy-1');
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, 'cred.json'), '{}');
    ctx.vendors.claude = {
      activeAccountId: 'copy-1',
      order: ['copy-1'],
      accounts: {
        'copy-1': {
          id: 'copy-1',
          label: 'alice@example.com',
          paused: false,
          lastIdentity: 'alice@example.com',
        },
      },
    };
    probeHostLogin.mockResolvedValue({ loggedIn: true, identity: 'alice@example.com' });

    await migrateVendorCopiesToSystemLogin(ctx, 'claude', { kind: 'available' });
    expect(adoptAccountAsSystemLogin).not.toHaveBeenCalled();
    expect(probeHostLogin).not.toHaveBeenCalled();
    expect(existsSync(copyDir)).toBe(true);
    expect(ctx.vendors.claude.accounts['copy-1']?.system).toBeUndefined();

    await migrateVendorCopiesToSystemLogin(ctx, 'claude', { kind: 'available' });
    expect(adoptAccountAsSystemLogin).not.toHaveBeenCalled();
    expect(probeHostLogin).not.toHaveBeenCalled();
  });

  test('migrateVendorCopiesToSystemLogin cleans dirs only for entries already marked system', async () => {
    const { ctx, home, adoptAccountAsSystemLogin, probeHostLogin } = createContext();
    const sysDir = join(home, 'accounts', 'cursor', 'sys-1');
    const copyDir = join(home, 'accounts', 'cursor', 'copy-1');
    mkdirSync(sysDir, { recursive: true });
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, 'auth.json'), '{}');
    ctx.vendors.cursor = {
      activeAccountId: 'sys-1',
      order: ['sys-1', 'copy-1'],
      accounts: {
        'sys-1': { id: 'sys-1', label: 'Sys', paused: false, system: true },
        'copy-1': {
          id: 'copy-1',
          label: 'bob@example.com',
          paused: false,
          lastIdentity: 'bob@example.com',
        },
      },
    };
    probeHostLogin.mockResolvedValue({ loggedIn: true, identity: 'bob@example.com' });

    await migrateVendorCopiesToSystemLogin(ctx, 'cursor', { kind: 'available' });
    expect(existsSync(sysDir)).toBe(false);
    expect(existsSync(copyDir)).toBe(true);
    expect(adoptAccountAsSystemLogin).not.toHaveBeenCalled();
    expect(probeHostLogin).not.toHaveBeenCalled();
  });

  test('probeVendorHostLogin handles disableHostProbes, logged_in, and logged_out results', async () => {
    const disabled = createContext({ disableHostProbes: true });
    expect(await probeVendorHostLogin(disabled.ctx, 'claude')).toEqual({ loggedIn: false });

    const { ctx } = createContext();
    Object.assign(ctx.runtimes.claude, {
      installation: vi.fn(async () => ({ kind: 'available', command: 'claude' })),
      authStatus: vi.fn(async () => ({
        kind: 'ok',
        value: { kind: 'logged_in', account: { email: 'alice@example.com', plan: 'max' } },
      })),
    });

    const ok = await probeVendorHostLogin(ctx, 'claude');
    expect(ok.loggedIn).toBe(true);
    expect(ok.identity).toBe('alice@example.com');
    expect(ok.plan).toBe('max');

    Object.assign(ctx.runtimes.codex, {
      installation: vi.fn(async () => ({ kind: 'available', command: 'codex' })),
      authStatus: vi.fn(async () => ({ kind: 'ok', value: { kind: 'logged_out' } })),
    });
    const out = await probeVendorHostLogin(ctx, 'codex');
    expect(out.loggedIn).toBe(false);
    expect(out.signedOut).toBe(true);
  });

  test('resolveVendorHostLogin and detectVendorHostLogin cache host login and clear on signedOut', async () => {
    const { ctx, probeHostLogin } = createContext();
    probeHostLogin.mockResolvedValue({ loggedIn: true, identity: 'alice@example.com' });

    const detected = await detectVendorHostLogin(ctx, 'cursor', { kind: 'available' });
    expect(detected).toEqual({ identity: 'alice@example.com' });

    expect(resolveVendorHostLogin(ctx, 'cursor', { loggedIn: false, signedOut: false })).toEqual({
      identity: 'alice@example.com',
    });

    expect(resolveVendorHostLogin(ctx, 'cursor', { loggedIn: false, signedOut: true })).toBeNull();
    expect(ctx.hostLogins.has('cursor')).toBe(false);
  });

  test('treats terminal installation unavailability and missing authStatus probe as signedOut without retrying', async () => {
    vi.useFakeTimers();
    try {
      const logs: string[] = [];
      const { ctx, notifyChange } = createContext({
        log: (line) => logs.push(line),
      });

      Object.assign(ctx.runtimes.cursor, {
        installation: vi.fn(async () => ({
          kind: 'unsupported',
          code: 'dependency_missing',
          reason: '@cursor/sdk is not installed',
        })),
      });
      const cursorProbe = await probeVendorHostLogin(ctx, 'cursor');
      expect(cursorProbe).toEqual({
        loggedIn: false,
        signedOut: true,
        reason: 'installation dependency_missing',
      });
      expect(resolveVendorHostLogin(ctx, 'cursor', cursorProbe)).toBeNull();

      Object.assign(ctx.runtimes.qoder, {
        installation: vi.fn(async () => ({
          kind: 'unsupported',
          code: 'unsupported_platform',
          reason: 'not supported on this host',
        })),
      });
      const qoderProbe = await probeVendorHostLogin(ctx, 'qoder');
      expect(qoderProbe).toEqual({
        loggedIn: false,
        signedOut: true,
        reason: 'installation unsupported_platform',
      });
      expect(resolveVendorHostLogin(ctx, 'qoder', qoderProbe)).toBeNull();

      Object.assign(ctx.runtimes['minimax-code'], {
        installation: vi.fn(async () => ({
          kind: 'available',
          via: 'executable',
          command: 'mcode',
        })),
        authStatus: undefined,
      });
      const minimaxProbe = await probeVendorHostLogin(ctx, 'minimax-code');
      expect(minimaxProbe).toEqual({
        loggedIn: false,
        signedOut: true,
        reason: 'auth status unsupported',
      });
      expect(resolveVendorHostLogin(ctx, 'minimax-code', minimaxProbe)).toBeNull();

      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(notifyChange).not.toHaveBeenCalled();
      expect(logs.some((line) => line.includes('asking again'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('backs off unclear host login probes across [30s, 120s, 600s] and pauses after 3 attempts', async () => {
    vi.useFakeTimers();
    try {
      const logs: string[] = [];
      const { ctx, notifyChange } = createContext({
        log: (line) => logs.push(line),
      });
      const timeoutHost = {
        loggedIn: false,
        signedOut: false,
        reason: 'auth status timed out',
      };

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(logs.at(-1)).toContain('asking again in 30s (attempt 1/3)');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(notifyChange).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(notifyChange).toHaveBeenCalledTimes(1);

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(logs.at(-1)).toContain('asking again in 120s (attempt 2/3)');
      await vi.advanceTimersByTimeAsync(119_999);
      expect(notifyChange).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(notifyChange).toHaveBeenCalledTimes(2);

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(logs.at(-1)).toContain('asking again in 600s (attempt 3/3)');
      await vi.advanceTimersByTimeAsync(599_999);
      expect(notifyChange).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(notifyChange).toHaveBeenCalledTimes(3);

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(logs.at(-1)).toContain('retry paused after 3 attempts');
      const logCountAfterPause = logs.length;

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(logs.length).toBe(logCountAfterPause);

      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(notifyChange).toHaveBeenCalledTimes(3);
      expect(logs.length).toBe(logCountAfterPause);
    } finally {
      vi.useRealTimers();
    }
  });

  test('resets host login retry attempts and cancels pending timer when vendor logs in', async () => {
    vi.useFakeTimers();
    try {
      const logs: string[] = [];
      const { ctx, notifyChange } = createContext({
        log: (line) => logs.push(line),
      });
      const timeoutHost = {
        loggedIn: false,
        signedOut: false,
        reason: 'auth status timed out',
      };

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(ctx.hostLoginRetryAttempts.get('minimax-code')).toBe(1);

      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(ctx.hostLoginRetryAttempts.get('minimax-code')).toBe(1);

      expect(
        resolveVendorHostLogin(ctx, 'minimax-code', {
          loggedIn: true,
          identity: 'user@example.com',
        }),
      ).toEqual({ identity: 'user@example.com' });
      expect(ctx.hostLoginRetryAttempts.has('minimax-code')).toBe(false);
      expect(ctx.hostLoginRetries.has('minimax-code')).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(notifyChange).not.toHaveBeenCalled();

      expect(
        resolveVendorHostLogin(ctx, 'minimax-code', { loggedIn: false, signedOut: true }),
      ).toBeNull();
      resolveVendorHostLogin(ctx, 'minimax-code', timeoutHost);
      expect(logs.at(-1)).toContain('asking again in 30s (attempt 1/3)');
      expect(ctx.hostLoginRetryAttempts.get('minimax-code')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
