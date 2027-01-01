import type { MachineAccountEntry, MachineAccountsCapabilities } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  type HelperAccountManagerLike,
  resolveHelperRuntimeEnv,
} from '../src/engine/oar/helper-crew/account-inheritance.js';
import type { RunnerAccountVendor, StoredAccountMeta } from '../src/engine/oar/runner-accounts.js';

const NOW = Date.parse('2027-01-01T12:00:00Z');

function makeMeta(id: string, overrides: Partial<StoredAccountMeta> = {}): StoredAccountMeta {
  return {
    id,
    label: id,
    ...overrides,
    paused: overrides.paused ?? false,
  };
}

function makeEntry(id: string, overrides: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    ...overrides,
    paused: overrides.paused ?? false,
  };
}

function makeManager(
  opts: {
    stored?: Partial<Record<RunnerAccountVendor, StoredAccountMeta[]>>;
    snapshot?: MachineAccountsCapabilities;
    active?: Partial<Record<RunnerAccountVendor, string | null>>;
    launchResult?: (
      vendor: RunnerAccountVendor,
      explicitAccountId?: string,
    ) => {
      accountId: string;
      env: Record<string, string>;
    } | null;
  } = {},
) {
  const resolveLaunchEnv = vi.fn((vendor: RunnerAccountVendor, explicitAccountId?: string) => {
    if (opts.launchResult) return opts.launchResult(vendor, explicitAccountId);
    const id = explicitAccountId ?? 'default-acc';
    return { accountId: id, env: { CAIRN_TEST_ACCOUNT: id } };
  });
  const manager: HelperAccountManagerLike = {
    activeAccountId: (vendor) => opts.active?.[vendor] ?? null,
    listVendorAccounts: (vendor) => opts.stored?.[vendor] ?? [],
    cachedSnapshot: () => opts.snapshot ?? {},
    resolveLaunchEnv,
  };
  return { manager, resolveLaunchEnv };
}

describe('helper-crew account-inheritance', () => {
  it('returns undefined for unsupported helper runtime or null launch env', () => {
    const { manager, resolveLaunchEnv } = makeManager();
    expect(
      resolveHelperRuntimeEnv({
        accounts: manager,
        helperRuntime: 'unknown-runtime',
        now: NOW,
      }),
    ).toBeUndefined();
    expect(resolveLaunchEnv).not.toHaveBeenCalled();

    const nullMgr = makeManager({
      stored: { codex: [makeMeta('acc-1')] },
      launchResult: () => null,
    });
    expect(
      resolveHelperRuntimeEnv({
        accounts: nullMgr.manager,
        helperRuntime: 'codex',
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it('inherits parent accountId when same vendor and usable', () => {
    const { manager, resolveLaunchEnv } = makeManager({
      stored: { codex: [makeMeta('acc-active'), makeMeta('acc-parent')] },
      active: { codex: 'acc-active' },
      snapshot: {
        codex: {
          activeAccountId: 'acc-active',
          accounts: [makeEntry('acc-active'), makeEntry('acc-parent')],
        },
      },
    });

    const result = resolveHelperRuntimeEnv({
      accounts: manager,
      helperRuntime: 'codex',
      parentRuntime: 'codex',
      parentAccountId: '  acc-parent  ',
      now: NOW,
    });

    expect(resolveLaunchEnv).toHaveBeenCalledWith('codex', 'acc-parent');
    expect(result?.accountId).toBe('acc-parent');
    expect(result?.env.CAIRN_TEST_ACCOUNT).toBe('acc-parent');
  });

  it('falls back to active or first usable account when parent is cross-vendor or paused/suspended/limited', () => {
    const crossVendor = makeManager({
      stored: { claude: [makeMeta('claude-1'), makeMeta('claude-2')] },
      active: { claude: 'claude-2' },
    });
    const resCross = resolveHelperRuntimeEnv({
      accounts: crossVendor.manager,
      helperRuntime: 'claude',
      parentRuntime: 'codex',
      parentAccountId: 'claude-1',
      now: NOW,
    });
    expect(crossVendor.resolveLaunchEnv).toHaveBeenCalledWith('claude', 'claude-2');
    expect(resCross?.accountId).toBe('claude-2');

    const blockedParent = makeManager({
      stored: {
        codex: [
          makeMeta('acc-paused', { paused: true }),
          makeMeta('acc-limited', { limitedUntil: NOW + 60_000 }),
          makeMeta('acc-cooldown', { cooldownUntil: NOW + 30_000 }),
          makeMeta('acc-healthy'),
        ],
      },
      active: { codex: 'acc-limited' },
    });
    const resFallback = resolveHelperRuntimeEnv({
      accounts: blockedParent.manager,
      helperRuntime: 'codex',
      parentRuntime: 'codex',
      parentAccountId: 'acc-paused',
      now: NOW,
    });
    expect(blockedParent.resolveLaunchEnv).toHaveBeenCalledWith('codex', 'acc-healthy');
    expect(resFallback?.accountId).toBe('acc-healthy');
  });

  it('filters snapshot states and unexpired exhausted usage windows, while allowing elapsed reset windows', () => {
    const { manager, resolveLaunchEnv } = makeManager({
      stored: {
        codex: [
          makeMeta('acc-signed-out'),
          makeMeta('acc-exhausted-future'),
          makeMeta('acc-exhausted-no-reset'),
          makeMeta('acc-limited-no-window'),
          makeMeta('acc-limited-elapsed'),
        ],
      },
      active: { codex: 'acc-exhausted-future' },
      snapshot: {
        codex: {
          activeAccountId: 'acc-exhausted-future',
          accounts: [
            makeEntry('acc-signed-out', { state: 'signed-out' }),
            makeEntry('acc-exhausted-future', {
              state: 'signed-in',
              usage: {
                updatedAt: NOW,
                windows: [
                  { id: 'w1', name: '5h', usedPercent: 100, resetsAt: '2027-01-01T13:00:00Z' },
                ],
              },
            }),
            makeEntry('acc-exhausted-no-reset', {
              state: 'signed-in',
              usage: {
                updatedAt: NOW,
                windows: [{ id: 'w2', name: '5h', usedPercent: 100 }],
              },
            }),
            makeEntry('acc-limited-no-window', { state: 'limited' }),
            makeEntry('acc-limited-elapsed', {
              state: 'limited',
              usage: {
                updatedAt: NOW,
                windows: [
                  { id: 'w3', name: '5h', usedPercent: 100, resetsAt: '2027-01-01T11:00:00Z' },
                ],
              },
            }),
          ],
        },
      },
    });

    const result = resolveHelperRuntimeEnv({
      accounts: manager,
      helperRuntime: 'codex',
      parentRuntime: 'codex',
      parentAccountId: 'acc-signed-out',
      now: NOW,
    });

    expect(resolveLaunchEnv).toHaveBeenCalledWith('codex', 'acc-limited-elapsed');
    expect(result?.accountId).toBe('acc-limited-elapsed');
  });

  it('calls resolveLaunchEnv without explicit accountId when no stored account is usable', () => {
    const { manager, resolveLaunchEnv } = makeManager({
      stored: { codex: [makeMeta('acc-paused', { paused: true })] },
      active: { codex: 'acc-paused' },
    });

    const result = resolveHelperRuntimeEnv({
      accounts: manager,
      helperRuntime: 'codex',
      now: NOW,
    });

    expect(resolveLaunchEnv).toHaveBeenCalledWith('codex');
    expect(result?.accountId).toBe('default-acc');
  });
});
