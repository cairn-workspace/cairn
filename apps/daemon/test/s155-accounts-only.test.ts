import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  RunnerAccountsManager,
  type RunnerAccountVendor,
} from '../src/runtime/oar/runner-accounts.js';

const onlyRuntime = (vendor: RunnerAccountVendor, runtime: unknown) =>
  Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [
      v,
      v === vendor ? runtime : { installation: async () => ({ kind: 'not_found' as const }) },
    ]),
  ) as never;

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s155 accounts-only without system default', () => {
  it('starts with zero accounts and null activeAccountId, never synthesizing a system slot', async () => {
    const home = makeTempDir('s155-empty-');
    const mgr = new RunnerAccountsManager({ home, disableHostProbes: true });
    expect(mgr.listVendorAccounts('claude')).toEqual([]);
    expect(mgr.activeAccountId('claude')).toBeNull();
    expect(mgr.resolveLaunchEnv('claude')).toBeNull();
    const caps = await mgr.snapshot();
    expect(caps.claude).toEqual({ activeAccountId: null, accounts: [], canSignIn: true });
  });

  it('strips legacy system entries from state.json on load and preserves managed accounts', () => {
    const home = makeTempDir('s155-legacy-');
    const accountsDir = join(home, 'accounts');
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          codex: {
            activeAccountId: 'system',
            order: ['system', 'acct_work'],
            accounts: {
              system: { id: 'system', label: '系统默认', paused: false },
              acct_work: { id: 'acct_work', label: 'work@example.com', paused: false },
            },
          },
          claude: {
            activeAccountId: 'system',
            order: ['system'],
            accounts: {
              system: { id: 'system', label: '系统默认', paused: false },
            },
          },
        },
      }),
    );

    const mgr = new RunnerAccountsManager({ home });
    expect(mgr.listVendorAccounts('codex').map((a) => a.id)).toEqual(['acct_work']);
    expect(mgr.activeAccountId('codex')).toBe('acct_work');
    expect(mgr.listVendorAccounts('claude')).toEqual([]);
    expect(mgr.activeAccountId('claude')).toBeNull();
  });

  it('deletes the active account by promoting the next managed account, then null when last is removed', async () => {
    const home = makeTempDir('s155-delete-');
    const mgr = new RunnerAccountsManager({ home, disableHostProbes: true });
    mgr.ensureAccount('claude', 'acct_1', 'first@example.com');
    mgr.ensureAccount('claude', 'acct_2', 'second@example.com');
    expect(mgr.activeAccountId('claude')).toBe('acct_1');

    expect(await mgr.deleteAccount('claude', 'acct_1')).toBe(true);
    expect(mgr.activeAccountId('claude')).toBe('acct_2');
    expect(mgr.listVendorAccounts('claude').map((a) => a.id)).toEqual(['acct_2']);

    expect(await mgr.deleteAccount('claude', 'acct_2')).toBe(true);
    expect(mgr.activeAccountId('claude')).toBeNull();
    expect(mgr.listVendorAccounts('claude')).toEqual([]);
    expect(mgr.resolveLaunchEnv('claude')).toBeNull();
  });

  it('reports a signed-in native CLI login as detected and adds it only when asked', async () => {
    const home = makeTempDir('s155-import-home-');
    const fakeUserHome = makeTempDir('s155-user-home-');
    const origHome = process.env.HOME;
    const origCodexHome = process.env.CODEX_HOME;
    process.env.HOME = fakeUserHome;
    delete process.env.CODEX_HOME;
    try {
      const fakeCursorRuntime = {
        installation: async () => ({
          kind: 'available' as const,
          via: 'executable' as const,
          command: 'cursor',
          version: '1.0.0',
        }),
        authStatus: async () => ({
          kind: 'logged_in' as const,
          account: { email: 'ian@cairn.dev' },
        }),
        accountUsage: async () => ({
          windows: [{ name: 'five_hour', usedPercent: 12 }],
          plan: 'Plus',
        }),
      };
      const mgr = new RunnerAccountsManager({
        home,
        runtimes: onlyRuntime('cursor', fakeCursorRuntime),
      });

      const before = await mgr.snapshot();
      expect(before.cursor).toEqual({
        activeAccountId: null,
        accounts: [],
        canSignIn: false,
        detected: { identity: 'ian@cairn.dev' },
      });
      expect(mgr.listVendorAccounts('cursor')).toEqual([]);

      const imported = await mgr.importHostLogin('cursor');
      const accounts = mgr.listVendorAccounts('cursor');
      expect(accounts.map((a) => a.id)).toEqual([imported]);
      expect(accounts[0]?.label).toBe('ian@cairn.dev');
      expect(accounts[0]?.system).toBe(true);
      expect(mgr.activeAccountId('cursor')).toBe(imported);
      expect(existsSync(join(home, 'accounts', 'cursor', imported!, 'auth.json'))).toBe(false);
      expect(mgr.resolveLaunchEnv('cursor')?.env).toEqual({});
      expect((await mgr.snapshot()).cursor?.detected).toBeUndefined();
      expect(await mgr.importHostLogin('cursor')).toBe(imported);
      expect(mgr.listVendorAccounts('cursor')).toHaveLength(1);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = origCodexHome;
    }
  });

  it('detects a login made after start, and never adds one by itself', async () => {
    const home = makeTempDir('s155-later-login-');
    let signedIn = false;
    const fakeCursorRuntime = {
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: 'cursor',
        version: '1.5.31',
      }),
      authStatus: async () =>
        signedIn
          ? { kind: 'logged_in' as const, account: { email: 'ultra@example.com' } }
          : { kind: 'logged_out' as const },
    };
    const mgr = new RunnerAccountsManager({
      home,
      runtimes: onlyRuntime('cursor', fakeCursorRuntime),
    });

    expect((await mgr.snapshot()).cursor?.detected).toBeUndefined();
    expect(await mgr.importHostLogin('cursor')).toBeNull();
    expect(mgr.listVendorAccounts('cursor')).toEqual([]);

    signedIn = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    expect((await mgr.snapshot()).cursor?.detected).toEqual({
      identity: 'ultra@example.com',
    });
    expect(mgr.listVendorAccounts('cursor')).toEqual([]);
    vi.useRealTimers();
  });
});
