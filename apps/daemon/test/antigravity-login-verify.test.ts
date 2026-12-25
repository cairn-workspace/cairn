import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, LoginResult } from '@botiverse/oar';
import type { MachineAccountLoginEventBody } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const NOT_INSTALLED = { installation: async () => ({ kind: 'not_found' as const }) };

function makeAntigravityManager(runtime: Partial<RunnerAccountRuntime>): {
  home: string;
  mgr: RunnerAccountsManager;
} {
  const home = makeTempDir('cairn-agy-verify-home-');
  const hostHome = makeTempDir('cairn-agy-verify-host-');
  const mgr = new RunnerAccountsManager({
    home,
    hostHome,
    runtimes: Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? runtime : NOT_INSTALLED]),
    ) as never,
  });
  return { home, mgr };
}

async function runFreshLogin(mgr: RunnerAccountsManager, loginId: string) {
  const events: MachineAccountLoginEventBody[] = [];
  await mgr.startLogin({
    loginId,
    vendor: 'antigravity',
    onEvent: (ev) => {
      events.push(ev);
    },
  });
  return events;
}

describe('fresh antigravity login verification', () => {
  test('fails and cleans up when antigravity-cli/cli.log reports 403 verification required', async () => {
    let storeDir = '';
    const validationUrl = 'https://support.google.com/accounts?p=al_alert';
    const { mgr } = makeAntigravityManager({
      installation: async (): Promise<AvailableInstallation> => ({
        kind: 'available',
        via: 'executable',
        command: 'agy',
        version: '1.6.0',
      }),
      login: async (
        _inst: unknown,
        _interaction: unknown,
        opts?: { env?: Record<string, string | undefined> },
      ): Promise<LoginResult> => {
        storeDir = String(opts?.env?.GEMINI_HOME ?? '');
        const cliDir = join(storeDir, 'antigravity-cli');
        mkdirSync(cliDir, { recursive: true });
        writeFileSync(
          join(cliDir, 'cli.log'),
          `ERROR PERMISSION_DENIED (code 403): Verify your account to continue. {"validation_url":"${validationUrl}"}\n`,
        );
        return { kind: 'logged_in', account: { email: 'new@example.com' } };
      },
      authStatus: async () => ({
        kind: 'unknown',
        detail: 'agy models ended without saying whether it is signed in',
      }),
    } as never);

    const events = await runFreshLogin(mgr, 'agy-403-root');
    const last = events.at(-1);
    expect(last?.state).toBe('failed');
    expect(last?.error).toContain(validationUrl);
    expect(existsSync(storeDir)).toBe(false);
    expect(mgr.listVendorAccounts('antigravity')).toEqual([]);
  });

  test('fails and cleans up when log/cli-*.log written during post-login probe reports 403 verification required', async () => {
    let storeDir = '';
    const validationUrl = 'https://support.google.com/accounts?p=al_alert&hl=en';
    const { mgr } = makeAntigravityManager({
      installation: async (): Promise<AvailableInstallation> => ({
        kind: 'available',
        via: 'executable',
        command: 'agy',
        version: '1.6.0',
      }),
      login: async (
        _inst: unknown,
        _interaction: unknown,
        opts?: { env?: Record<string, string | undefined> },
      ): Promise<LoginResult> => {
        storeDir = String(opts?.env?.GEMINI_HOME ?? '');
        return { kind: 'logged_in' };
      },
      authStatus: async () => {
        const logDir = join(storeDir, 'antigravity-cli', 'log');
        mkdirSync(logDir, { recursive: true });
        writeFileSync(
          join(logDir, 'cli-20261225.log'),
          `PERMISSION_DENIED (code 403): Verify your account to continue.\nvalidation_url=${validationUrl}\n`,
        );
        return { kind: 'unknown', detail: 'agy models failed' };
      },
    } as never);

    const events = await runFreshLogin(mgr, 'agy-403-nested');
    const last = events.at(-1);
    expect(last?.state).toBe('failed');
    expect(last?.error).toContain(validationUrl);
    expect(existsSync(storeDir)).toBe(false);
    expect(mgr.listVendorAccounts('antigravity')).toEqual([]);
  });

  test.each(['unknown', 'logged_out'] as const)(
    'fails and cleans up when post-login probe returns %s with empty identity',
    async (kind) => {
      let storeDir = '';
      const { mgr } = makeAntigravityManager({
        installation: async (): Promise<AvailableInstallation> => ({
          kind: 'available',
          via: 'executable',
          command: 'agy',
          version: '1.6.0',
        }),
        login: async (
          _inst: unknown,
          _interaction: unknown,
          opts?: { env?: Record<string, string | undefined> },
        ): Promise<LoginResult> => {
          storeDir = String(opts?.env?.GEMINI_HOME ?? '');
          return { kind: 'logged_in' };
        },
        authStatus: async () =>
          kind === 'unknown'
            ? { kind: 'unknown', detail: 'agy models ended without saying whether it is signed in' }
            : { kind: 'logged_out' },
      } as never);

      const events = await runFreshLogin(mgr, `agy-${kind}`);
      const last = events.at(-1);
      expect(last?.state).toBe('failed');
      expect(existsSync(storeDir)).toBe(false);
      expect(mgr.listVendorAccounts('antigravity')).toEqual([]);
    },
  );

  test('succeeds and labels account with probed email instead of raw acct_<hex>', async () => {
    const { mgr } = makeAntigravityManager({
      installation: async (): Promise<AvailableInstallation> => ({
        kind: 'available',
        via: 'executable',
        command: 'agy',
        version: '1.6.0',
      }),
      login: async (): Promise<LoginResult> => ({ kind: 'logged_in' }),
      authStatus: async () => ({
        kind: 'logged_in',
        account: { email: 'verified@example.com' },
      }),
    } as never);

    const events = await runFreshLogin(mgr, 'agy-ok');
    const last = events.at(-1);
    expect(last?.state).toBe('completed');
    const saved = mgr.listVendorAccounts('antigravity');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.label).toBe('verified@example.com');
  });
});
