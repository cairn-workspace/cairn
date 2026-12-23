import type { StreamRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  buildAccountSwitchContinuationPrompt,
  withOarSessionAccount,
} from '../src/services/providers/automatic-account-switch-eligibility.js';

describe('automatic-account-switch-eligibility', () => {
  it('attaches account metadata to OAR session rows when runtime has a vendor and accountId', () => {
    const store = {
      readSessionMetadata: (id: string) =>
        id === 's1' ? { accountId: 'acct-1' } : id === 's2' ? { accountId: '   ' } : null,
    } as never;

    expect(withOarSessionAccount(store, { id: 's1', runtime: 'claude' })).toEqual({
      id: 's1',
      runtime: 'claude',
      account: { vendor: 'claude', accountId: 'acct-1' },
    });
    expect(withOarSessionAccount(store, { id: 's2', runtime: 'claude' })).toEqual({
      id: 's2',
      runtime: 'claude',
    });
    expect(withOarSessionAccount(store, { id: 's3', runtime: 'claude' })).toEqual({
      id: 's3',
      runtime: 'claude',
    });
  });

  it('builds a continuation prompt summarizing recent tool, command, file, and assistant records', () => {
    const records: StreamRecord[] = [
      {
        oarSeq: 0,
        at: 1,
        kind: 'user',
        payload: { text: 'Original user goal' },
      },
      {
        oarSeq: 1,
        at: 2,
        kind: 'tool',
        payload: { name: 'read_file', title: 'Read config' },
      },
      {
        oarSeq: 2,
        at: 3,
        kind: 'command',
        payload: { command: 'pnpm test' },
      },
      {
        oarSeq: 3,
        at: 4,
        kind: 'file',
        payload: { path: 'src/index.ts' },
      },
      {
        oarSeq: 4,
        at: 5,
        kind: 'assistant',
        payload: { text: 'Checked config and tests.' },
      },
    ] as never;

    const prompt = buildAccountSwitchContinuationPrompt(records, {
      prompt: 'Original user goal',
      ownerInputs: [{ text: 'Follow up check', at: 10 }],
    } as never);
    expect(prompt).toContain('Original user goal');
    expect(prompt).toContain('Follow up check');
  });

  it('builds a minimal continuation prompt when no prior work records exist', () => {
    expect(buildAccountSwitchContinuationPrompt([], { prompt: 'Start fresh' } as never)).toBe(
      'Start fresh',
    );
    expect(
      buildAccountSwitchContinuationPrompt([], {
        prompt: 'Start fresh',
        ownerInputs: [{ text: 'New instruction', at: 1 }],
      } as never),
    ).toContain('New instruction');
    expect(buildAccountSwitchContinuationPrompt([], null)).toBe('Continue the task.');
  });
});
