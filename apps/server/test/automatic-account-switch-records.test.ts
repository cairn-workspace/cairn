import { describe, expect, it, vi } from 'vitest';
import {
  appendAccountSwitchStreamRecord,
  publishTeamAccountSwitchEvent,
  quotaHoldResetAt,
  resolveSessionFromAccountId,
} from '../src/services/providers/automatic-account-switch-records.js';

describe('automatic-account-switch-records', () => {
  it('computes quota hold reset timestamps from resetsAt or retryAfterMs', () => {
    const now = 1_700_000_000_000;
    expect(quotaHoldResetAt({ retryAfterMs: 30_000 }, now)).toBe(now + 30_000);
    expect(quotaHoldResetAt({ retryAfterMs: 0 }, now)).toBeNull();
    expect(quotaHoldResetAt({ retryAfterMs: -500 }, now)).toBeNull();
    expect(quotaHoldResetAt({}, now)).toBeNull();
  });

  it('resolves session accountId from metadata, then activeAccountId, then first account', () => {
    const caps = {
      accounts: {
        claude: {
          activeAccountId: 'active-acct',
          accounts: [{ id: 'first-acct' }],
        },
      },
    } as never;
    const storeWithMeta = { readSessionMetadata: () => ({ accountId: 'meta-acct' }) } as never;
    const storeNoMeta = { readSessionMetadata: () => null } as never;

    expect(resolveSessionFromAccountId(storeWithMeta, 's1', caps, 'claude')).toBe('meta-acct');
    expect(resolveSessionFromAccountId(storeNoMeta, 's1', caps, 'claude')).toBe('active-acct');
    expect(
      resolveSessionFromAccountId(
        storeNoMeta,
        's1',
        {
          accounts: { claude: { activeAccountId: ' ', accounts: [{ id: 'first-acct' }] } },
        } as never,
        'claude',
      ),
    ).toBe('first-acct');
    expect(resolveSessionFromAccountId(storeNoMeta, 's1', null, 'claude')).toBe('');
  });

  it('appends a validated lifecycle account-switch record after the latest epoch sequence', async () => {
    const appendServerOwned = vi.fn(async () => {});
    const store = {
      readAll: () => [
        { runEpoch: 1, oarSeq: 0 },
        { runEpoch: 2, oarSeq: 4 },
        { runEpoch: 2, oarSeq: 2 },
      ],
      appendServerOwned,
    } as never;

    await appendAccountSwitchStreamRecord(store, 'sess-1', 2, {
      event: 'account_switch',
      state: 'switched',
      vendor: 'claude',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      automatic: true,
    });
    expect(appendServerOwned).toHaveBeenCalledTimes(1);
    const arg = (
      appendServerOwned.mock.calls[0] as unknown as [{ records: Array<{ oarSeq: number }> }]
    )[0];
    expect(arg.records[0]?.oarSeq).toBe(5);
  });

  it('publishes account_switch team events via ctx.hub.publish', () => {
    let emitted: unknown;
    const ctx = {
      hub: {
        publish: (_teamId: string, factory: () => unknown) => {
          emitted = factory();
        },
      },
    } as never;

    publishTeamAccountSwitchEvent(ctx, {
      teamId: 't1',
      machineId: 'm1',
      vendor: 'claude',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      state: 'switched',
      automatic: true,
      sessionIds: ['s1'],
      reason: 'no-account',
    });
    expect(emitted).toEqual({
      type: 'account_switch',
      machineId: 'm1',
      vendor: 'claude',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      state: 'switched',
      automatic: true,
      sessionIds: ['s1'],
      reason: 'no-account',
    });
  });
});
