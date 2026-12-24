import { describe, expect, test } from 'vitest';
import { accountSyncFit, runnerRunsVendor } from '../src/records/account-sync.js';
import type { MachineCapabilities } from '../src/records/machine-capabilities.js';

type Runner = Pick<MachineCapabilities, 'accounts' | 'runtimes'>;

const login = (state: 'signed-in' | 'signed-out' | 'limited' = 'signed-in') => ({
  id: `cx-${state}`,
  label: 'owner@example.com',
  identity: 'owner@example.com',
  state,
  paused: false,
});

const runner = (
  accounts: Runner['accounts'],
  installState?: 'available' | 'not_found' | 'unsupported',
): Runner =>
  ({
    accounts,
    ...(installState === undefined
      ? {}
      : {
          runtimes: [{ runtime: 'codex', installState, installable: true, authState: 'unknown' }],
        }),
  }) as Runner;

const KEY = 'who:owner@example.com';
const empty = { codex: { activeAccountId: null, accounts: [] } };

describe('whether a runner would gain an account by syncing it', () => {
  test('a runner with the login, signed in or out of quota, already has it', () => {
    expect(
      accountSyncFit(
        runner({ codex: { activeAccountId: null, accounts: [login()] } }),
        'codex',
        KEY,
      ),
    ).toBe('has');
    expect(
      accountSyncFit(
        runner({ codex: { activeAccountId: null, accounts: [login('limited')] } }, 'available'),
        'codex',
        KEY,
      ),
    ).toBe('has');
  });

  test('a runner whose login of it signed out takes a fresh one', () => {
    expect(
      accountSyncFit(
        runner({ codex: { activeAccountId: null, accounts: [login('signed-out')] } }, 'available'),
        'codex',
        KEY,
      ),
    ).toBe('stale');
  });

  test('a runner with the CLI installed and no login of it is ready', () => {
    expect(accountSyncFit(runner(empty, 'available'), 'codex', KEY)).toBe('ready');
    expect(accountSyncFit(runner(empty), 'codex', KEY)).toBe('ready');
  });

  test('an empty slot on a runner whose CLI is not installed takes nothing', () => {
    expect(accountSyncFit(runner(empty, 'not_found'), 'codex', KEY)).toBe('not-installed');
    expect(accountSyncFit(runner(empty, 'unsupported'), 'codex', KEY)).toBe('not-installed');
    expect(accountSyncFit(runner({}), 'codex', KEY)).toBe('not-installed');
    expect(accountSyncFit(null, 'codex', KEY)).toBe('not-installed');
  });

  test('a runner runs a vendor only with its slot and, when it reports runtimes, its CLI available', () => {
    expect(runnerRunsVendor(runner(empty, 'available'), 'codex')).toBe(true);
    expect(runnerRunsVendor(runner(empty), 'codex')).toBe(true);
    expect(runnerRunsVendor(runner(empty, 'not_found'), 'codex')).toBe(false);
    expect(runnerRunsVendor(runner({}, 'available'), 'codex')).toBe(false);
    expect(runnerRunsVendor(undefined, 'codex')).toBe(false);
  });
});
