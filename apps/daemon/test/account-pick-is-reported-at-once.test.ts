import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function managerWithTwoAccounts() {
  const home = mkdtempSync(join(tmpdir(), 'cairn-account-pick-'));
  homes.push(home);
  let release: (() => void) | undefined;
  let hold: Promise<void> | undefined;
  const available: RunnerAccountRuntime = {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/mock-cli',
      version: '1.0.0',
    }),
    authStatus: async () => ({ kind: 'logged_in', source: 'mock' }),
    listModels: async () => ({ kind: 'ok', models: [{ id: 'mock', label: 'Mock' }] }),
  };
  const slow: RunnerAccountRuntime = {
    installation: async () => {
      await hold;
      return { kind: 'not_found' };
    },
  };
  const absent: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
  const manager = new RunnerAccountsManager({
    home,
    runtimes: {
      ...Object.fromEntries(RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, absent])),
      opencode: available,
      codex: slow,
    },
  });
  manager.ensureAccount('opencode', 'acct-a');
  manager.ensureAccount('opencode', 'acct-b');
  manager.setActive('opencode', 'acct-a');
  return {
    manager,
    holdSlowVendor() {
      hold = new Promise((resolve) => {
        release = resolve;
      });
    },
    release: () => release?.(),
  };
}

describe('the account the owner picks is what the runner reports', () => {
  test('right after the pick, before the accounts are read again', async () => {
    const { manager } = managerWithTwoAccounts();
    expect((await manager.snapshot()).opencode?.activeAccountId).toBe('acct-a');
    manager.setActive('opencode', 'acct-b');
    expect(manager.cachedSnapshot().opencode?.activeAccountId).toBe('acct-b');
  });

  test('when the pick arrives while another vendor is still being read', async () => {
    const { manager, holdSlowVendor, release } = managerWithTwoAccounts();
    holdSlowVendor();
    const reading = manager.snapshot();
    await expect
      .poll(() => manager.cachedSnapshot().opencode?.accounts.map((entry) => entry.state))
      .toEqual(['signed-in', 'signed-in']);
    manager.setActive('opencode', 'acct-b');
    release();
    expect((await reading).opencode?.activeAccountId).toBe('acct-b');
  });
});
