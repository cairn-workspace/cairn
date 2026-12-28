import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

function vendorWhoseRefreshInvalidatesEveryOtherCopy(userHome: string) {
  let current = 'r1';
  let generation = 1;
  const credentialsFile = (dir: string) => join(dir, '.credentials.json');
  const configDir = (env: Record<string, string | undefined>) =>
    env.CLAUDE_CONFIG_DIR ?? join(userHome, '.cursor');
  const stored = (dir: string): string | null => {
    try {
      return JSON.parse(readFileSync(credentialsFile(dir), 'utf8')).claudeAiOauth.refreshToken;
    } catch {
      return null;
    }
  };
  return {
    seedHostLogin() {
      mkdirSync(join(userHome, '.cursor'), { recursive: true });
      writeFileSync(
        credentialsFile(join(userHome, '.cursor')),
        JSON.stringify({ claudeAiOauth: { refreshToken: current } }),
      );
    },
    refresh(env: Record<string, string | undefined>): boolean {
      const dir = configDir(env);
      if (stored(dir) !== current) return false;
      generation += 1;
      current = `r${generation}`;
      writeFileSync(
        credentialsFile(dir),
        JSON.stringify({ claudeAiOauth: { refreshToken: current } }),
      );
      return true;
    },
    runtime: {
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: 'cursor',
        version: '2.1.351',
      }),
      authStatus: async (_inst: unknown, opts?: { env?: Record<string, string> }) =>
        stored(configDir(opts?.env ?? {})) === current
          ? { kind: 'logged_in' as const, account: { email: 'ian@example.com' } }
          : { kind: 'logged_out' as const },
    },
  };
}

describe('a login the owner also uses in his terminal', () => {
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  let userHome: string;
  let home: string;

  beforeEach(() => {
    userHome = makeTempDir('rot-user-home-');
    home = makeTempDir('rot-cairn-home-');
    process.env.HOME = userHome;
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  afterEach(() => {
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.CLAUDE_CONFIG_DIR !== undefined)
      process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
    while (temps.length > 0) {
      const dir = temps.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays signed-in in Cairn after Cairn and the terminal each refresh it', async () => {
    const vendor = vendorWhoseRefreshInvalidatesEveryOtherCopy(userHome);
    vendor.seedHostLogin();
    const noInst = { installation: async () => ({ kind: 'not_found' as const }) };
    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'cursor' ? vendor.runtime : noInst]),
    ) as never;
    const mgr = new RunnerAccountsManager({ home, runtimes });
    await mgr.importHostLogin('cursor');
    const first = (await mgr.snapshot()).cursor?.accounts[0];
    expect(first?.state).toBe('signed-in');

    const launch = mgr.resolveLaunchEnv('cursor');
    expect(vendor.refresh(launch?.env ?? {})).toBe(true);
    expect(vendor.refresh({})).toBe(true);
    expect(vendor.refresh(launch?.env ?? {})).toBe(true);

    const after = (await mgr.snapshot()).cursor?.accounts[0];
    expect(after?.state).toBe('signed-in');
  });

  it('is never copied into the Cairn account store', async () => {
    const vendor = vendorWhoseRefreshInvalidatesEveryOtherCopy(userHome);
    vendor.seedHostLogin();
    const noInst = { installation: async () => ({ kind: 'not_found' as const }) };
    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'cursor' ? vendor.runtime : noInst]),
    ) as never;
    const mgr = new RunnerAccountsManager({ home, runtimes });
    const id = (await mgr.importHostLogin('cursor')) ?? '';
    expect(id).not.toBe('');
    expect(existsSync(join(home, 'accounts', 'cursor', id, '.credentials.json'))).toBe(false);
  });

  it('a removed host login that Cairn could not sign out is offered again and comes back with one import', async () => {
    const vendor = vendorWhoseRefreshInvalidatesEveryOtherCopy(userHome);
    vendor.seedHostLogin();
    const noInst = { installation: async () => ({ kind: 'not_found' as const }) };
    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'cursor' ? vendor.runtime : noInst]),
    ) as never;
    const mgr = new RunnerAccountsManager({ home, runtimes });
    await mgr.deleteAccount('cursor', (await mgr.importHostLogin('cursor')) ?? '');
    expect(mgr.listVendorAccounts('cursor')).toEqual([]);
    const removed = (await mgr.snapshot()).cursor;
    expect(removed?.accounts).toEqual([]);
    expect(removed?.detected).toEqual({ identity: 'ian@example.com' });

    const events: Array<{ state: string; accountId?: string }> = [];
    await mgr.startLogin({
      loginId: 'login-1',
      vendor: 'cursor',
      mode: 'import',
      onEvent: (ev) => {
        events.push(ev as never);
      },
    });
    expect(events.at(-1)?.state).toBe('completed');
    const entry = (await mgr.snapshot()).cursor?.accounts[0];
    expect(entry?.state).toBe('signed-in');
    expect(entry?.id).toBe(events.at(-1)?.accountId);
  });
});
