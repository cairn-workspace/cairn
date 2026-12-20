import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { doubaoAccountRuntime } from '../src/runtime/oar/doubao-account-runtime.js';
import {
  defaultRunnerAccountRuntime,
  RUNNER_ACCOUNT_VENDORS,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-account-win-'));
  tempDirs.push(dir);
  return dir;
}

const NOT_INSTALLED = { installation: async () => ({ kind: 'not_found' as const }) };

describe.runIf(process.platform === 'win32')('signing in on Windows', () => {
  test('agy cannot be kept from opening its own browser here, so the runner lets it open the local one', async () => {
    const real = defaultRunnerAccountRuntime('antigravity');
    const installation = {
      kind: 'available' as const,
      via: 'executable' as const,
      command: process.execPath,
      version: '1.5.31',
    };
    expect(
      await real.login?.(installation as never, { onUrl: () => {}, onCode: () => {} } as never, {
        openBrowser: false,
      }),
    ).toMatchObject({ kind: 'unsupported', reason: 'browser_suppression_unavailable' });

    const calls: (boolean | undefined)[] = [];
    let signedIn = false;
    const runtime = {
      installation: async () => installation,
      authStatus: async () =>
        signedIn
          ? { kind: 'logged_in', account: { email: 'agy@example.com' } }
          : { kind: 'logged_out' },
      login: async (inst: never, interaction: never, options?: { openBrowser?: boolean }) => {
        calls.push(options?.openBrowser);
        if (options?.openBrowser === false)
          return real.login?.(inst, interaction, options as never);
        signedIn = true;
        return { kind: 'logged_in' };
      },
    } as never;
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      runtimes: Object.fromEntries(
        RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? runtime : NOT_INSTALLED]),
      ) as never,
    });
    const events: { state: string; error?: string }[] = [];
    await mgr.startLogin({
      loginId: 'agy-win',
      vendor: 'antigravity',
      onEvent: (event) => {
        events.push({
          state: event.state,
          ...(event.error === undefined ? {} : { error: event.error }),
        });
      },
    });

    expect(calls).toEqual([false, true]);
    expect(events.at(-1)?.state).toBe('completed');
    expect(events.some((event) => event.error?.includes('launcher'))).toBe(false);
  });

  test.runIf(process.env.CAIRN_WINDOWS_DOUBAO_CLI === '1')(
    'the installed Doubao CLI is found and asked whether it is signed in',
    async () => {
      const userHome = process.env.CAIRN_WINDOWS_USER_HOME;
      if (userHome === undefined)
        throw new Error('CAIRN_WINDOWS_USER_HOME names the runner user home');
      const testHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      process.env.HOME = userHome;
      process.env.USERPROFILE = userHome;
      try {
        const inst = await doubaoAccountRuntime.installation();
        expect(inst.kind).toBe('available');
        if (inst.kind !== 'available') return;
        const status = await doubaoAccountRuntime.authStatus(inst, { timeoutMs: 120_000 });
        expect(status, JSON.stringify(status)).toMatchObject({
          kind: 'logged_out',
          source: 'doubao-cli',
        });

        const mgr = new RunnerAccountsManager({ home: tempDir(), probeTimeoutMs: 120_000 });
        const slot = (await mgr.snapshot()).doubao;
        expect(slot).toMatchObject({ accounts: [] });
        expect(slot?.detected).toBeUndefined();
      } finally {
        process.env.HOME = testHome.HOME;
        process.env.USERPROFILE = testHome.USERPROFILE;
      }
    },
    240_000,
  );
});
