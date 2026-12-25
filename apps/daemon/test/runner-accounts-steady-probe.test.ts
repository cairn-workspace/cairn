import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineVendorAccounts } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveVendorHostLogin } from '../src/runtime/oar/runner-accounts/host-login.js';
import { deferSlowVendorProbe } from '../src/runtime/oar/runner-accounts/local-fast-probe.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  RunnerAccountsManager,
  type RunnerAccountVendor,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-steady-probe-'));
  tempDirs.push(dir);
  return dir;
}

async function deferred(
  known: { identity?: string } | null,
  detected: { identity?: string } | null,
) {
  const notifyChange = vi.fn();
  const emitted: MachineVendorAccounts[] = [];
  deferSlowVendorProbe({
    vendor: 'doubao',
    known,
    activeAccountId: null,
    canSignIn: true,
    detect: async () => detected,
    persist: () => {},
    onVendorSnapshot: (_vendor, data) => emitted.push(data),
    notifyChange,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { notified: notifyChange.mock.calls.length, last: emitted.at(-1)?.detected };
}

describe('a slow background sign-in probe asks for another round only when its answer is new', () => {
  test('the same login again ends the round, so probing does not loop', async () => {
    expect(await deferred({ identity: 'ID 1' }, { identity: 'ID 1' })).toEqual({
      notified: 0,
      last: { identity: 'ID 1' },
    });
    expect((await deferred({}, {})).notified).toBe(0);
    expect((await deferred(null, null)).notified).toBe(0);
  });

  test('a login found, changed or gone is reported once', async () => {
    expect(await deferred(null, { identity: 'ID 1' })).toEqual({
      notified: 1,
      last: { identity: 'ID 1' },
    });
    expect(await deferred({ identity: 'ID 1' }, { identity: 'ID 2' })).toEqual({
      notified: 1,
      last: { identity: 'ID 2' },
    });
    expect(await deferred({ identity: 'ID 1' }, null)).toEqual({ notified: 1, last: undefined });
  });
});

type Answer = 'in' | 'out' | 'unclear' | 'models-error' | 'install-timeout' | 'not-installed';

function managerFor(
  vendor: RunnerAccountVendor,
  home: string,
  cli: { answer: Answer },
  log?: (line: string) => void,
) {
  return new RunnerAccountsManager({
    home,
    ...(log !== undefined ? { log } : {}),
    hostHome: tempDir(),
    probeTimeoutMs: 60,
    usageProbeTimeoutMs: 60,
    runtimes: Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [
        v,
        v !== vendor
          ? { installation: async () => ({ kind: 'not_found' }) }
          : {
              installation: async () => {
                if (cli.answer === 'install-timeout') return new Promise<never>(() => {});
                if (cli.answer === 'not-installed') return { kind: 'not_found' };
                return { kind: 'available', via: 'executable', command: v, version: '1.0.0' };
              },
              authStatus: async () =>
                cli.answer === 'in' || cli.answer === 'models-error'
                  ? { kind: 'logged_in', account: { email: 'me@example.com' } }
                  : cli.answer === 'out'
                    ? { kind: 'logged_out' }
                    : {
                        kind: 'unknown',
                        detail: 'agy models ended without saying whether it is signed in',
                      },
              listModels: async () =>
                cli.answer === 'models-error'
                  ? { kind: 'error', message: 'agy models exited with code 1' }
                  : { kind: 'ok', models: [{ id: 'm', name: 'm' }] },
            },
      ]),
    ) as never,
  });
}

const OAR_VENDORS = RUNNER_ACCOUNT_VENDORS.filter(
  (vendor) => vendor !== 'devin' && vendor !== 'codebuddy' && vendor !== 'doubao',
);

describe.each(OAR_VENDORS)(
  '%s: a probe that says nothing keeps the last clear answer',
  (vendor) => {
    async function signedInRunner() {
      vi.useFakeTimers({ toFake: ['Date'] });
      const cli: { answer: Answer } = { answer: 'in' };
      const home = tempDir();
      const mgr = managerFor(vendor, home, cli);
      await mgr.importHostLogin(vendor);
      const entry = async (from = mgr) => {
        vi.setSystemTime(Date.now() + 5_000);
        return (await from.snapshot())[vendor]?.accounts[0];
      };
      expect((await entry())?.state).toBe('signed-in');
      return { cli, home, entry };
    }

    test.each(['unclear', 'install-timeout', 'models-error'] as const)('%s', async (answer) => {
      const { cli, home, entry } = await signedInRunner();
      cli.answer = answer;
      expect(await entry()).toMatchObject({ state: 'signed-in', identity: 'me@example.com' });
      const restarted = managerFor(vendor, home, cli);
      expect(await entry(restarted)).toMatchObject({
        state: 'signed-in',
        identity: 'me@example.com',
      });
    });

    test('signing out is still reported at once, and an unclear answer after it does not undo it', async () => {
      const { cli, entry } = await signedInRunner();
      cli.answer = 'out';
      expect((await entry())?.state).toBe('signed-out');
      cli.answer = 'unclear';
      expect((await entry())?.state).toBe('unknown');
    });

    test('a removed CLI is not reported as signed in', async () => {
      const { cli, entry } = await signedInRunner();
      cli.answer = 'not-installed';
      expect((await entry())?.state).not.toBe('signed-in');
    });
  },
);

describe('the Runner log', () => {
  test('says once what went wrong and what the Runner does about it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const lines: string[] = [];
    const cli: { answer: Answer } = { answer: 'in' };
    const mgr = managerFor('antigravity', tempDir(), cli, (line) => lines.push(line));
    await mgr.importHostLogin('antigravity');
    const probe = async (answer: Answer) => {
      cli.answer = answer;
      vi.setSystemTime(Date.now() + 5_000);
      await mgr.snapshot();
    };
    await probe('in');
    lines.length = 0;
    await probe('unclear');
    await probe('unclear');
    await probe('in');
    const own = lines.filter((line) => line.includes('acct_'));
    expect(own).toHaveLength(2);
    expect(own[0]).toContain('ended without saying whether it is signed in');
    expect(own[0]).toContain('keeping signed-in');
    expect(own[1]).toContain('unclear -> signed-in');
  });

  test('does not repeat an answer that only a missing one interrupted', () => {
    const lines: string[] = [];
    const ctx = {
      log: (line: string) => lines.push(line),
      hostLogins: new Map(),
      hostLoginLogged: new Map(),
      hostLoginSeenOut: new Set(),
      hostLoginRetries: new Set(['devin']),
      hostLoginRetryAttempts: new Map(),
      hostLoginRetryExhausted: new Set(),
      hostLoginRetryTimers: new Map(),
    } as never;
    for (let i = 0; i < 5; i += 1) {
      resolveVendorHostLogin(ctx, 'devin', { loggedIn: false, signedOut: true, reason: 'out' });
      resolveVendorHostLogin(ctx, 'devin', { loggedIn: false });
    }
    expect(lines.filter((line) => line.includes(' none '))).toEqual([
      '[accounts] devin host login none (out)',
    ]);
  });
});
