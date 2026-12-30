import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LogoutOptions, LogoutResult } from '@botiverse/oar';
import { codebuddyRuntime } from '@botiverse/oar';
import { accountDirFor, accountProbeEnvFor } from '@cairn/oar-runtime';
import {
  ACCOUNT_COPY_MODE,
  accountVendorSignsInOncePerRunner,
  accountVendorSignsOutOnRemoval,
} from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CLAUDE_SYNC_TOKEN_FILE } from '../src/runtime/oar/account-sync-material.js';
import {
  defaultRunnerAccountRuntime,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
  type RunnerAccountVendor,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-account-removal-'));
  tempDirs.push(dir);
  return dir;
}

const CB_ACCOUNT = { uid: 'u-1', nickname: 'cb-owner', type: 'personal', token: 'cb-token' };

function fakeCodebuddyCli(dir: string, loginFile: string): string {
  const path = join(dir, 'codebuddy');
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require('node:fs');
const loginFile = ${JSON.stringify(loginFile)};
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const frame = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (frame.type !== 'control_request') continue;
    let response;
    if (frame.request.subtype === 'logout') {
      fs.rmSync(loginFile, { force: true });
      response = { success: true };
    } else {
      const account = fs.existsSync(loginFile) ? JSON.parse(fs.readFileSync(loginFile, 'utf8')) : null;
      response = { models: [], account };
    }
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'success', response } }) + '\\n');
  }
});
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const NOT_INSTALLED: RunnerAccountRuntime = {
  installation: async () => ({ kind: 'not_found' }),
  sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
  refusedSessionOptions: {},
  manualCompaction: { kind: 'unsupported', reason: 'not supported' },
  listModels: async () => ({ kind: 'ok', models: [] }),
  authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
};

function onlyVendor(vendor: RunnerAccountVendor, runtime: RunnerAccountRuntime) {
  return Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === vendor ? runtime : NOT_INSTALLED]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
}

function installed(command: string): Pick<RunnerAccountRuntime, 'installation'> {
  return {
    installation: async () => ({ kind: 'available', via: 'executable', command, version: '9.9.9' }),
  };
}

describe.skipIf(process.platform === 'win32')('removing a CodeBuddy account', () => {
  test('signs CodeBuddy out on the runner, so adding an account starts a new sign-in instead of bringing the same one back', async () => {
    const dir = tempDir();
    const loginFile = join(dir, 'codebuddy-login.json');
    writeFileSync(loginFile, JSON.stringify(CB_ACCOUNT));
    const logins = { count: 0 };
    const mgr = new RunnerAccountsManager({
      home: join(dir, 'runner'),
      runtimes: onlyVendor('codebuddy', {
        ...NOT_INSTALLED,
        ...installed(fakeCodebuddyCli(dir, loginFile)),
        listModels: async () => ({ kind: 'ok', models: [{ id: 'hy3', name: 'Hy3' }] }),
        authStatus: codebuddyRuntime.authStatus,
        logout: codebuddyRuntime.logout,
        login: async () => {
          logins.count += 1;
          return { kind: 'logged_in' };
        },
      }),
    });
    expect((await mgr.snapshot()).codebuddy?.detected).toEqual({ identity: 'cb-owner' });
    const imported = await mgr.importHostLogin('codebuddy');

    await mgr.deleteAccount('codebuddy', imported ?? '');

    expect(existsSync(loginFile)).toBe(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    await mgr.startLogin({ loginId: 'next', vendor: 'codebuddy', onEvent: () => {} });
    expect(logins.count).toBe(1);
  });

  test('adding an account while the removal is still signing CodeBuddy out waits for the sign-out', async () => {
    let signedIn = true;
    let releaseLogout = () => {};
    const logoutReleased = new Promise<void>((resolve) => {
      releaseLogout = resolve;
    });
    const logins = { count: 0 };
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: onlyVendor('codebuddy', {
        ...NOT_INSTALLED,
        ...installed('codebuddy'),
        listModels: async () => ({ kind: 'ok', models: [{ id: 'hy3', name: 'Hy3' }] }),
        authStatus: async () =>
          signedIn
            ? { kind: 'logged_in', source: 'cli', account: { displayName: 'cb-owner' } }
            : { kind: 'logged_out', source: 'cli' },
        logout: async () => {
          await logoutReleased;
          signedIn = false;
          return { kind: 'logged_out' };
        },
        login: async () => {
          logins.count += 1;
          return { kind: 'logged_in' };
        },
      }),
    });
    const imported = (await mgr.snapshot()).codebuddy?.accounts ?? [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5_000);

    const removal = mgr.deleteAccount('codebuddy', imported[0]?.id ?? '');
    const adding = mgr.startLogin({ loginId: 'next', vendor: 'codebuddy', onEvent: () => {} });
    await new Promise((resolve) => setImmediate(resolve));
    releaseLogout();
    await Promise.all([removal, adding]);

    expect(logins.count).toBe(1);
  });
});

describe('removing an account', () => {
  test.each(RUNNER_ACCOUNT_VENDORS.filter(accountVendorSignsOutOnRemoval))(
    'removed from every runner, %s signs out through its own logout, with that account sign-in',
    async (vendor) => {
      const home = tempDir();
      const logouts: LogoutOptions[] = [];
      const mgr = new RunnerAccountsManager({
        home,
        runtimes: onlyVendor(vendor, {
          ...NOT_INSTALLED,
          ...installed(vendor),
          logout: async (_installation, options): Promise<LogoutResult> => {
            logouts.push(options ?? {});
            return { kind: 'logged_out' };
          },
        }),
      });
      mgr.ensureAccount(vendor, 'acct_gone', 'Gone');

      await mgr.deleteAccount(vendor, 'acct_gone', { everywhere: true });

      expect(logouts).toHaveLength(1);
      expect(logouts[0]?.env).toMatchObject(accountProbeEnvFor(home, vendor, 'acct_gone'));
      expect(mgr.listVendorAccounts(vendor)).toEqual([]);
    },
  );

  test.each(
    RUNNER_ACCOUNT_VENDORS.filter(
      (vendor) =>
        accountVendorSignsOutOnRemoval(vendor) && !accountVendorSignsInOncePerRunner(vendor),
    ),
  )(
    'removed from this runner only, the %s sign-in Cairn keeps for the account is deleted without a logout',
    async (vendor) => {
      const home = tempDir();
      const logout = vi.fn(async (): Promise<LogoutResult> => ({ kind: 'logged_out' }));
      const mgr = new RunnerAccountsManager({
        home,
        runtimes: onlyVendor(vendor, { ...NOT_INSTALLED, ...installed(vendor), logout }),
      });
      mgr.ensureAccount(vendor, 'acct_copy', 'me@example.com');

      await mgr.deleteAccount(vendor, 'acct_copy');

      expect(logout).not.toHaveBeenCalled();
      expect(mgr.listVendorAccounts(vendor)).toEqual([]);
      expect(existsSync(accountDirFor(home, vendor, 'acct_copy'))).toBe(false);
    },
  );

  test.each(['claude', 'antigravity', 'codex'] as const)(
    'removed from this runner only, an imported %s terminal login is removed from Cairn without signing out the host CLI',
    async (vendor) => {
      const home = tempDir();
      mkdirSync(join(home, 'accounts'), { recursive: true });
      writeFileSync(
        join(home, 'accounts', 'state.json'),
        JSON.stringify({
          version: 1,
          vendors: {
            [vendor]: {
              activeAccountId: 'acct_host',
              order: ['acct_host'],
              accounts: {
                acct_host: {
                  id: 'acct_host',
                  label: 'me@example.com',
                  paused: false,
                  system: true,
                },
              },
              importedSystemLogin: true,
            },
          },
        }),
      );
      const logout = vi.fn(async (): Promise<LogoutResult> => ({ kind: 'logged_out' }));
      const mgr = new RunnerAccountsManager({
        home,
        runtimes: onlyVendor(vendor, { ...NOT_INSTALLED, ...installed(vendor), logout }),
      });

      await mgr.deleteAccount(vendor, 'acct_host');

      expect(logout).not.toHaveBeenCalled();
      expect(mgr.listVendorAccounts(vendor)).toEqual([]);
    },
  );

  test('removed with everywhere: true, an imported claude terminal login signs out through its runtime logout', async () => {
    const home = tempDir();
    mkdirSync(join(home, 'accounts'), { recursive: true });
    writeFileSync(
      join(home, 'accounts', 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          claude: {
            activeAccountId: 'acct_host',
            order: ['acct_host'],
            accounts: {
              acct_host: { id: 'acct_host', label: 'me@example.com', paused: false, system: true },
            },
            importedSystemLogin: true,
          },
        },
      }),
    );
    const logout = vi.fn(async (): Promise<LogoutResult> => ({ kind: 'logged_out' }));
    const mgr = new RunnerAccountsManager({
      home,
      runtimes: onlyVendor('claude', { ...NOT_INSTALLED, ...installed('claude'), logout }),
    });

    await mgr.deleteAccount('claude', 'acct_host', { everywhere: true });

    expect(logout).toHaveBeenCalledTimes(1);
    expect(mgr.listVendorAccounts('claude')).toEqual([]);
  });

  test('a CodeBuddy sign-out that fails keeps the account, because the runner is still signed in', async () => {
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: onlyVendor('codebuddy', {
        ...NOT_INSTALLED,
        ...installed('codebuddy'),
        logout: async () => ({ kind: 'failed', reason: 'timed_out' }),
      }),
    });
    mgr.ensureAccount('codebuddy', 'acct_cb', 'cb-owner');

    await expect(mgr.deleteAccount('codebuddy', 'acct_cb')).rejects.toThrow(/still signed in/);

    expect(mgr.listVendorAccounts('codebuddy').map((account) => account.id)).toEqual(['acct_cb']);
    expect(mgr.activeAccountId('codebuddy')).toBe('acct_cb');
  });

  test('a Claude copy that runs on the token another runner shared is removed without a logout', async () => {
    const home = tempDir();
    const logout = vi.fn(async (): Promise<LogoutResult> => ({ kind: 'logged_out' }));
    const mgr = new RunnerAccountsManager({
      home,
      runtimes: onlyVendor('claude', { ...NOT_INSTALLED, ...installed('claude'), logout }),
    });
    mgr.ensureAccount('claude', 'acct_copy', 'me@example.com');
    writeFileSync(
      join(accountDirFor(home, 'claude', 'acct_copy'), CLAUDE_SYNC_TOKEN_FILE),
      `sk-ant-oat01-${'a'.repeat(40)}\n`,
    );

    await mgr.deleteAccount('claude', 'acct_copy');

    expect(logout).not.toHaveBeenCalled();
    expect(mgr.listVendorAccounts('claude')).toEqual([]);
  });

  test.each(RUNNER_ACCOUNT_VENDORS)(
    '%s signs out on removal exactly when its runtime has a logout and its login is not copied between runners',
    (vendor) => {
      expect(accountVendorSignsOutOnRemoval(vendor)).toBe(
        vendor !== 'antigravity' &&
          typeof defaultRunnerAccountRuntime(vendor).logout === 'function' &&
          ACCOUNT_COPY_MODE[vendor] !== 'copy',
      );
    },
  );
});
