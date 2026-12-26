import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountVendorSignsInOncePerRunner, accountVendorSignsOutOnRemoval } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
  type RunnerAccountVendor,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-account-detect-'));
  tempDirs.push(dir);
  return dir;
}

const NOT_INSTALLED = { installation: async () => ({ kind: 'not_found' as const }) };

interface HostCli {
  signedIn: boolean;
  logins: { openBrowser: boolean | undefined }[];
  logouts: number;
  firstLogin?: 'browser-refused';
}

function hostCli(vendor: RunnerAccountVendor, cli: HostCli): RunnerAccountRuntime {
  return {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: vendor,
      version: '1.0.0',
    }),
    authStatus: async (_inst: unknown, options?: { env?: Record<string, string | null> }) =>
      Object.values(options?.env ?? {}).some((value) => value?.includes('acct_extra') === true)
        ? { kind: 'logged_in', source: 'cli', account: { email: 'extra@example.com' } }
        : cli.signedIn
          ? { kind: 'logged_in', source: 'cli', account: { email: `${vendor}@example.com` } }
          : { kind: 'logged_out', source: 'cli' },
    listModels: async () => ({ kind: 'ok', models: [{ id: 'm', name: 'm' }] }),
    login: async (_inst: unknown, _interaction: unknown, options?: { openBrowser?: boolean }) => {
      cli.logins.push({ openBrowser: options?.openBrowser });
      if (cli.firstLogin === 'browser-refused' && cli.logins.length === 1) {
        return {
          kind: 'unsupported',
          reason: 'browser_suppression_unavailable',
          detail: 'agy opens its own browser and this machine cannot replace its launcher',
        };
      }
      cli.signedIn = true;
      return { kind: 'logged_in' };
    },
    logout: async () => {
      cli.logouts += 1;
      cli.signedIn = false;
      return { kind: 'logged_out' };
    },
  } as never;
}

function managerFor(
  vendor: RunnerAccountVendor,
  cli: HostCli,
  home: string = tempDir(),
): RunnerAccountsManager {
  return new RunnerAccountsManager({
    home,
    hostHome: tempDir(),
    runtimes: Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === vendor ? hostCli(vendor, cli) : NOT_INSTALLED]),
    ) as never,
  });
}

async function login(
  mgr: RunnerAccountsManager,
  vendor: RunnerAccountVendor,
  mode?: 'import' | 'replace',
) {
  const events: { state: string; accountId?: string; error?: string }[] = [];
  await mgr.startLogin({
    loginId: `L-${vendor}-${mode ?? 'sign-in'}`,
    vendor,
    ...(mode === undefined ? {} : { mode }),
    onEvent: (event) => {
      events.push({
        state: event.state,
        ...(event.accountId === undefined ? {} : { accountId: event.accountId }),
        ...(event.error === undefined ? {} : { error: event.error }),
      });
    },
  });
  return events;
}

describe.each(RUNNER_ACCOUNT_VENDORS)(
  '%s: a detected login is offered, never added by itself',
  (vendor) => {
    test('the host login shows as detected while the runner holds no account for it', async () => {
      const cli: HostCli = { signedIn: true, logins: [], logouts: 0 };
      const mgr = managerFor(vendor, cli);

      const snap = await mgr.snapshot();

      expect(snap[vendor]?.accounts).toEqual([]);
      expect(snap[vendor]?.detected).toEqual({ identity: `${vendor}@example.com` });
      expect(mgr.listVendorAccounts(vendor)).toEqual([]);
    });

    test('importing adds it in one step, with no sign-in and no logout', async () => {
      const cli: HostCli = { signedIn: true, logins: [], logouts: 0 };
      const mgr = managerFor(vendor, cli);

      const events = await login(mgr, vendor, 'import');

      expect(events.map((event) => event.state)).toEqual(['completed']);
      expect(cli.logins).toEqual([]);
      expect(cli.logouts).toBe(0);
      const snap = await mgr.snapshot();
      expect(snap[vendor]?.detected).toBeUndefined();
      expect(snap[vendor]?.accounts.map((account) => [account.id, account.state])).toEqual([
        [events[0]?.accountId, 'signed-in'],
      ]);
      expect(snap[vendor]?.accounts[0]?.hostLogin).toBe(true);
      expect(mgr.resolveLaunchEnv(vendor)).toEqual({ accountId: events[0]?.accountId, env: {} });
    });

    test('importing when nothing is signed in fails and adds nothing', async () => {
      const cli: HostCli = { signedIn: false, logins: [], logouts: 0 };
      const mgr = managerFor(vendor, cli);

      const events = await login(mgr, vendor, 'import');

      expect(events.map((event) => event.state)).toEqual(['failed']);
      expect(cli.logins).toEqual([]);
      expect(mgr.listVendorAccounts(vendor)).toEqual([]);
    });
  },
);

describe.each(
  RUNNER_ACCOUNT_VENDORS.filter((vendor) => !accountVendorSignsInOncePerRunner(vendor)),
)('%s: the host login and extra accounts live side by side', (vendor) => {
  function withExtraAccount(): string {
    const home = tempDir();
    mkdirSync(join(home, 'accounts'), { recursive: true });
    writeFileSync(
      join(home, 'accounts', 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          [vendor]: {
            activeAccountId: 'acct_extra',
            order: ['acct_extra'],
            accounts: {
              acct_extra: { id: 'acct_extra', label: 'extra@example.com', paused: false },
            },
          },
        },
      }),
    );
    mkdirSync(join(home, 'accounts', vendor, 'acct_extra', '.gemini'), { recursive: true });
    return home;
  }

  test('a host login beside an account in its own folder is offered and imported in place', async () => {
    const cli: HostCli = { signedIn: true, logins: [], logouts: 0 };
    const mgr = managerFor(vendor, cli, withExtraAccount());

    expect((await mgr.snapshot())[vendor]?.detected).toEqual({ identity: `${vendor}@example.com` });
    const events = await login(mgr, vendor, 'import');

    expect(events.map((event) => event.state)).toEqual(['completed']);
    expect(cli.logins).toEqual([]);
    const imported = events[0]?.accountId ?? '';
    expect(mgr.listVendorAccounts(vendor).map((meta) => [meta.id, meta.system === true])).toEqual([
      ['acct_extra', false],
      [imported, true],
    ]);
    expect(mgr.resolveLaunchEnv(vendor, imported)?.env).toEqual({});
    expect((await mgr.snapshot())[vendor]?.detected).toBeUndefined();
  });

  test('an extra account signs in to a folder of its own, never the host login', () => {
    const home = withExtraAccount();
    const mgr = managerFor(vendor, { signedIn: true, logins: [], logouts: 0 }, home);

    const env = mgr.resolveLaunchEnv(vendor, 'acct_extra')?.env ?? {};

    expect(Object.keys(env)).not.toHaveLength(0);
    for (const value of Object.values(env).filter((entry) => entry.startsWith('/'))) {
      expect(value.startsWith(join(home, 'accounts', vendor, 'acct_extra'))).toBe(true);
    }
  });
});

describe.each(RUNNER_ACCOUNT_VENDORS.filter(accountVendorSignsInOncePerRunner))(
  '%s keeps one sign-in per OS user',
  (vendor) => {
    test('signing in again replaces the held account: the old one signs out, the new one signs in', async () => {
      const cli: HostCli = { signedIn: true, logins: [], logouts: 0 };
      const mgr = managerFor(vendor, cli);
      const held = await login(mgr, vendor, 'import');
      const heldId = held[0]?.accountId;

      const events = await login(mgr, vendor, 'replace');

      expect(cli.logouts).toBe(accountVendorSignsOutOnRemoval(vendor) ? 1 : 0);
      expect(cli.logins).toHaveLength(1);
      expect(events.at(-1)?.state).toBe('completed');
      const ids = mgr.listVendorAccounts(vendor).map((meta) => meta.id);
      expect(ids).toEqual([events.at(-1)?.accountId]);
      expect(ids).not.toContain(heldId);
    });

    test('a sign-in that does not ask to replace leaves the held account alone', async () => {
      const cli: HostCli = { signedIn: true, logins: [], logouts: 0 };
      const mgr = managerFor(vendor, cli);
      await login(mgr, vendor, 'import');

      const events = await login(mgr, vendor);

      expect(events.map((event) => event.state)).toEqual(['failed']);
      expect(cli.logouts).toBe(0);
      expect(cli.logins).toEqual([]);
    });
  },
);

describe('a CLI that opens its own browser', () => {
  test('says which vendors it can sign in, so a CLI without a sign-in command is offered import only', async () => {
    const signedOut = (): HostCli => ({ signedIn: false, logins: [], logouts: 0 });
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      hostHome: tempDir(),
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((v) => [
          v,
          v === 'devin'
            ? { ...(hostCli(v, signedOut()) as object), login: undefined }
            : v === 'codex'
              ? hostCli(v, signedOut())
              : NOT_INSTALLED,
        ]),
      ) as never,
    });

    const snap = await mgr.snapshot();

    expect(snap.devin?.canSignIn).toBe(false);
    expect(snap.codex?.canSignIn).toBe(true);
  });

  test('signs in by letting it open the local browser when the runner cannot keep it closed', async () => {
    const cli: HostCli = {
      signedIn: false,
      logins: [],
      logouts: 0,
      firstLogin: 'browser-refused',
    };
    const mgr = managerFor('antigravity', cli);

    const events = await login(mgr, 'antigravity');

    expect(cli.logins).toEqual([{ openBrowser: false }, { openBrowser: true }]);
    expect(events.map((event) => event.state)).toEqual(['starting', 'completed']);
    expect(events.some((event) => event.error?.includes('launcher'))).toBe(false);
  });
});

describe('a host CLI that is slow to answer', () => {
  test('keeps a found login through a probe that cannot tell, and drops it only when the CLI says signed out', async () => {
    let answer: 'in' | 'unknown' | 'out' = 'in';
    const runtime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: 'agy',
        version: '1',
      }),
      authStatus: async () =>
        answer === 'in'
          ? { kind: 'logged_in', account: { email: 'agy@example.com' } }
          : answer === 'out'
            ? { kind: 'logged_out' }
            : { kind: 'unknown', detail: 'agy models timed out' },
    } as never;
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? runtime : NOT_INSTALLED]),
      ) as never,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const later = () => vi.setSystemTime(Date.now() + 5_000);

    expect((await mgr.snapshot()).antigravity?.detected).toEqual({ identity: 'agy@example.com' });
    answer = 'unknown';
    later();
    expect((await mgr.snapshot()).antigravity?.detected).toEqual({ identity: 'agy@example.com' });
    expect(await mgr.importHostLogin('antigravity')).not.toBeNull();
    vi.useRealTimers();
  });

  test('a CLI whose version check timed out is asked again, not taken as missing', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    let ready = false;
    const runtime = {
      installation: async () =>
        ready
          ? { kind: 'available', via: 'executable', command: 'agy', version: '1' }
          : {
              kind: 'unsupported',
              code: 'readiness_failed',
              via: 'executable',
              command: 'agy',
              reason: 'agy --version timed out',
            },
      authStatus: async () => ({ kind: 'logged_in', account: { email: 'agy@example.com' } }),
    } as never;
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? runtime : NOT_INSTALLED]),
      ) as never,
    });
    let changes = 0;
    mgr.watch(() => {
      changes += 1;
    });

    expect((await mgr.snapshot()).antigravity?.detected).toBeUndefined();
    vi.advanceTimersByTime(60_000);
    expect(changes).toBe(1);
    ready = true;
    expect((await mgr.snapshot()).antigravity?.detected).toEqual({ identity: 'agy@example.com' });
    vi.useRealTimers();
  });

  test('a first probe that cannot tell asks again soon instead of waiting for the next refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    let answer: 'in' | 'unknown' = 'unknown';
    const runtime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: 'agy',
        version: '1',
      }),
      authStatus: async () =>
        answer === 'in'
          ? { kind: 'logged_in', account: { email: 'agy@example.com' } }
          : { kind: 'unknown', detail: 'agy models timed out' },
    } as never;
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? runtime : NOT_INSTALLED]),
      ) as never,
    });
    let changes = 0;
    mgr.watch(() => {
      changes += 1;
    });

    expect((await mgr.snapshot()).antigravity?.detected).toBeUndefined();
    expect(changes).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(changes).toBe(1);
    answer = 'in';
    expect((await mgr.snapshot()).antigravity?.detected).toEqual({ identity: 'agy@example.com' });
    vi.useRealTimers();
  });

  test('importing clears detected from cachedSnapshot immediately before a slow re-probe resolves', async () => {
    const cli: HostCli = { signedIn: true, logins: [], logouts: 0 };
    const mgr = managerFor('antigravity', cli);

    expect((await mgr.snapshot()).antigravity?.detected).toEqual({
      identity: 'antigravity@example.com',
    });
    expect(mgr.cachedSnapshot().antigravity?.detected).toEqual({
      identity: 'antigravity@example.com',
    });

    const importedId = await mgr.importHostLogin('antigravity');
    expect(importedId).not.toBeNull();
    expect(mgr.cachedSnapshot().antigravity?.detected).toBeUndefined();
    expect(mgr.cachedSnapshot().antigravity?.accounts.map((a) => [a.id, a.state])).toEqual([
      [importedId, 'signed-in'],
    ]);
  });

  test('an in-flight snapshot started before import cannot resurrect detected after import completes', async () => {
    let releaseExtraAuth!: () => void;
    let extraProbeStarted = false;
    const runtime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: 'agy',
        version: '1',
      }),
      authStatus: async (_inst: unknown, options?: { env?: Record<string, string | null> }) => {
        if (Object.values(options?.env ?? {}).some((v) => v?.includes('acct_extra') === true)) {
          extraProbeStarted = true;
          await new Promise<void>((resolve) => {
            releaseExtraAuth = resolve;
          });
          return { kind: 'logged_in', account: { email: 'extra@example.com' } };
        }
        return { kind: 'logged_in', account: { email: 'agy@example.com' } };
      },
    } as never;
    const home = tempDir();
    mkdirSync(join(home, 'accounts'), { recursive: true });
    writeFileSync(
      join(home, 'accounts', 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          antigravity: {
            activeAccountId: 'acct_extra',
            order: ['acct_extra'],
            accounts: {
              acct_extra: { id: 'acct_extra', label: 'extra@example.com', paused: false },
            },
          },
        },
      }),
    );
    mkdirSync(join(home, 'accounts', 'antigravity', 'acct_extra', '.gemini'), {
      recursive: true,
    });
    const mgr = new RunnerAccountsManager({
      home,
      hostHome: tempDir(),
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? runtime : NOT_INSTALLED]),
      ) as never,
    });

    const pendingSnap = mgr.snapshot();
    await vi.waitFor(() => expect(extraProbeStarted).toBe(true));
    const importedId = await mgr.importHostLogin('antigravity');
    expect(importedId).not.toBeNull();

    releaseExtraAuth();
    const snap = await pendingSnap;
    expect(snap.antigravity?.detected).toBeUndefined();
    expect(mgr.cachedSnapshot().antigravity?.detected).toBeUndefined();
  });
});
