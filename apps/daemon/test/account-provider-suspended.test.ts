import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-account-suspended-'));
  tempDirs.push(dir);
  return dir;
}

const GOOGLE_DISABLED =
  '403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service. Please submit an appeal at https://antigravity.google.com/appeal.';

interface FakeAgy {
  googleAnswer: 'disabled' | 'ok';
}

function fakeAgy(agy: FakeAgy): RunnerAccountRuntime {
  return {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: 'agy',
      version: '1.5.7',
    }),
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'cli',
      account: { email: 'b@example.com', plan: 'Google AI Pro' },
    }),
    accountUsage: async () => ({
      kind: 'ok',
      windows: [{ label: 'Gemini Models · Weekly Limit', usedRatio: 0 }],
    }),
    listModels: async () => {
      if (agy.googleAnswer === 'disabled') throw new Error(GOOGLE_DISABLED);
      return { kind: 'ok', models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }] };
    },
    login: async () => ({ kind: 'logged_in' }),
  } as never;
}

const NOT_INSTALLED = { installation: async () => ({ kind: 'not_found' as const }) };

function managerAt(home: string, agy: FakeAgy): RunnerAccountsManager {
  return new RunnerAccountsManager({
    home,
    hostHome: tempDir(),
    runtimes: Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((v) => [v, v === 'antigravity' ? fakeAgy(agy) : NOT_INSTALLED]),
    ) as never,
  });
}

async function signInAgain(mgr: RunnerAccountsManager, accountId: string): Promise<string[]> {
  const states: string[] = [];
  await mgr.startLogin({
    loginId: `L-${accountId}`,
    vendor: 'antigravity',
    accountId,
    onEvent: (event) => {
      states.push(event.state);
    },
  });
  return states;
}

test('an agy account Google disabled shows as disabled with its appeal page, never as signed in', async () => {
  const home = tempDir();
  const agy: FakeAgy = { googleAnswer: 'disabled' };
  const mgr = managerAt(home, agy);
  mgr.ensureAccount('antigravity', 'acct_b', 'acct_b');

  const entry = (await mgr.snapshot()).antigravity?.accounts[0];
  expect(entry?.state).toBe('suspended');
  expect(entry?.appealUrl).toBe('https://antigravity.google.com/appeal');

  agy.googleAnswer = 'ok';
  const afterRestart = (await managerAt(home, agy).snapshot()).antigravity?.accounts[0];
  expect(afterRestart?.state).toBe('suspended');
});

test('a disabled account the server reported stays disabled until it signs in again', async () => {
  const home = tempDir();
  const agy: FakeAgy = { googleAnswer: 'ok' };
  const mgr = managerAt(home, agy);
  mgr.ensureAccount('antigravity', 'acct_b', 'acct_b');
  mgr.patchAccount('antigravity', 'acct_b', {
    suspended: { appealUrl: 'https://antigravity.google.com/appeal' },
  });
  expect((await mgr.snapshot()).antigravity?.accounts[0]?.state).toBe('suspended');

  expect(await signInAgain(mgr, 'acct_b')).toContain('completed');
  const signedIn = (await mgr.snapshot()).antigravity?.accounts[0];
  expect(signedIn?.state).toBe('signed-in');
  expect(signedIn?.appealUrl).toBeUndefined();
});
