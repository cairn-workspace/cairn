import { ACCOUNT_SWITCH_EVENT, WORKER_COMPACTION_EVENT } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  appendAccountSwitchStreamRecord,
  appendWorkerCompactionStreamRecord,
} from '../src/runtime/oar/oar-lifecycle-records.js';

describe('oar-lifecycle-records', () => {
  it('appends a validated account_switch lifecycle record after the latest sequence in the target epoch', async () => {
    const appendServerOwned = vi.fn(
      async (_arg: { records: Array<{ oarSeq: number; kind: string; payload: unknown }> }) => {},
    );
    const store = {
      readAll: () => [
        { runEpoch: 1, oarSeq: 99 },
        { runEpoch: 2, oarSeq: 4 },
        { runEpoch: 2, oarSeq: 2 },
      ],
      appendServerOwned,
    } as never;

    await appendAccountSwitchStreamRecord(store, 'sess-1', 2, {
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'antigravity',
      fromAccountId: 'acct-a',
      toAccountId: 'acct-b',
      fromLabel: 'a@cairn.test',
      toLabel: 'b@cairn.test',
      machineName: 'Mac',
      automatic: true,
    });

    expect(appendServerOwned).toHaveBeenCalledTimes(1);
    const arg = appendServerOwned.mock.calls[0]?.[0];
    expect(arg?.records[0]?.oarSeq).toBe(5);
    expect(arg?.records[0]?.kind).toBe('lifecycle');
    expect(arg?.records[0]?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'antigravity',
      fromAccountId: 'acct-a',
      toAccountId: 'acct-b',
      fromLabel: 'a@cairn.test',
      toLabel: 'b@cairn.test',
      machineName: 'Mac',
      automatic: true,
    });
  });

  it('appends a validated compaction lifecycle record after the latest sequence in the target epoch', async () => {
    const appendServerOwned = vi.fn(
      async (_arg: { records: Array<{ oarSeq: number; kind: string; payload: unknown }> }) => {},
    );
    const store = {
      readAll: () => [
        { runEpoch: 1, oarSeq: 99 },
        { runEpoch: 2, oarSeq: 4 },
        { runEpoch: 2, oarSeq: 2 },
      ],
      appendServerOwned,
    } as never;

    await appendWorkerCompactionStreamRecord(store, 'sess-1', 2, {
      event: WORKER_COMPACTION_EVENT,
      trigger: 'context_threshold',
      summary: 'Compacted summary.',
      entries: 12,
    });

    expect(appendServerOwned).toHaveBeenCalledTimes(1);
    const arg = appendServerOwned.mock.calls[0]?.[0];
    expect(arg?.records[0]?.oarSeq).toBe(5);
    expect(arg?.records[0]?.kind).toBe('lifecycle');
    expect(arg?.records[0]?.payload).toMatchObject({
      event: WORKER_COMPACTION_EVENT,
      trigger: 'context_threshold',
      summary: 'Compacted summary.',
      entries: 12,
    });
  });
});
