import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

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
    expect(caps.claude).toEqual({ activeAccountId: null, scope: 'multi_account', accounts: [] });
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

  it('deletes the active account by promoting the next managed account, then null when last is removed', () => {
    const home = makeTempDir('s155-delete-');
    const mgr = new RunnerAccountsManager({ home });
    mgr.ensureAccount('claude', 'acct_1', 'first@example.com');
    mgr.ensureAccount('claude', 'acct_2', 'second@example.com');
    expect(mgr.activeAccountId('claude')).toBe('acct_1');

    expect(mgr.deleteAccount('claude', 'acct_1')).toBe(true);
    expect(mgr.activeAccountId('claude')).toBe('acct_2');
    expect(mgr.listVendorAccounts('claude').map((a) => a.id)).toEqual(['acct_2']);

    expect(mgr.deleteAccount('claude', 'acct_2')).toBe(true);
    expect(mgr.activeAccountId('claude')).toBeNull();
    expect(mgr.listVendorAccounts('claude')).toEqual([]);
    expect(mgr.resolveLaunchEnv('claude')).toBeNull();
  });

  it('imports a pre-existing signed-in native CLI login once into a Cairn-managed account', async () => {
    const home = makeTempDir('s155-import-home-');
    const fakeUserHome = makeTempDir('s155-user-home-');
    const nativeCodexDir = join(fakeUserHome, '.codex');
    mkdirSync(nativeCodexDir, { recursive: true });
    writeFileSync(
      join(nativeCodexDir, 'auth.json'),
      JSON.stringify({ access_token: 'tok-native' }),
    );

    const origHome = process.env.HOME;
    const origCodexHome = process.env.CODEX_HOME;
    process.env.HOME = fakeUserHome;
    delete process.env.CODEX_HOME;
    try {
      const fakeCodexRuntime = {
        installation: async () => ({
          kind: 'available' as const,
          via: 'executable' as const,
          command: 'codex',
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
        runtimes: { codex: fakeCodexRuntime as never },
      });
      await mgr.importNativeCliLoginIfNeeded('codex', {
        kind: 'available',
        via: 'executable',
        command: 'codex',
        version: '1.0.0',
      });

      const accounts = mgr.listVendorAccounts('codex');
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.id).not.toBe('system');
      expect(accounts[0]?.id.startsWith('acct_')).toBe(true);
      expect(accounts[0]?.label).toBe('ian@cairn.dev');
      expect(mgr.activeAccountId('codex')).toBe(accounts[0]?.id);
      const copiedAuth = join(home, 'accounts', 'codex', accounts[0]!.id, 'auth.json');
      expect(existsSync(copiedAuth)).toBe(true);
      expect(readFileSync(copiedAuth, 'utf8')).toContain('tok-native');

      // Deleting the imported account does NOT re-import native CLI login on next check
      mgr.deleteAccount('codex', accounts[0]!.id);
      await mgr.importNativeCliLoginIfNeeded('codex', {
        kind: 'available',
        via: 'executable',
        command: 'codex',
        version: '1.0.0',
      });
      expect(mgr.listVendorAccounts('codex')).toEqual([]);
      expect(mgr.activeAccountId('codex')).toBeNull();
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = origCodexHome;
    }
  });

  it('does not poison state when initially logged out and auto-adopts once signed in', async () => {
    const home = makeTempDir('s155-later-login-');
    let signedIn = false;
    const makeFakeAgyRuntime = () => ({
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: 'agy',
        version: '1.5.31',
      }),
      authStatus: async () =>
        signedIn
          ? { kind: 'logged_in' as const, account: { email: 'ultra@example.com' } }
          : { kind: 'logged_out' as const },
    });
    const mgr1 = new RunnerAccountsManager({
      home,
      runtimes: { antigravity: makeFakeAgyRuntime() as never },
    });

    expect(await mgr1.importNativeCliLoginIfNeeded('antigravity')).toBe(false);
    expect(mgr1.listVendorAccounts('antigravity')).toEqual([]);

    signedIn = true;
    const mgr2 = new RunnerAccountsManager({
      home,
      runtimes: { antigravity: makeFakeAgyRuntime() as never },
    });
    expect(await mgr2.importNativeCliLoginIfNeeded('antigravity')).toBe(true);
    const adopted = mgr2.listVendorAccounts('antigravity');
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.label).toBe('ultra@example.com');

    mgr2.deleteAccount('antigravity', adopted[0]!.id);
    const mgr3 = new RunnerAccountsManager({
      home,
      runtimes: { antigravity: makeFakeAgyRuntime() as never },
    });
    expect(await mgr3.importNativeCliLoginIfNeeded('antigravity')).toBe(false);
    expect(mgr3.listVendorAccounts('antigravity')).toEqual([]);
  });

  it('self-heals legacy state.json with importedSystemLogin=true and empty accounts', async () => {
    const home = makeTempDir('s155-heal-poisoned-');
    const accountsDir = join(home, 'accounts');
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          antigravity: {
            activeAccountId: null,
            order: [],
            accounts: {},
            importedSystemLogin: true,
          },
        },
      }),
    );
    const fakeAgyRuntime = {
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: 'agy',
        version: '1.5.31',
      }),
      authStatus: async () => ({
        kind: 'logged_in' as const,
        account: { email: 'macmini@example.com' },
      }),
    };
    const mgr = new RunnerAccountsManager({
      home,
      runtimes: { antigravity: fakeAgyRuntime as never },
    });

    expect(await mgr.importNativeCliLoginIfNeeded('antigravity')).toBe(true);
    expect(mgr.listVendorAccounts('antigravity')[0]?.label).toBe('macmini@example.com');
  });
});
