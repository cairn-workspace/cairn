import { describe, expect, test } from 'vitest';
import {
  type MachineAccountEntry,
  type MachineCapabilities,
  machineAccountEntrySchema,
  mergeReportedCapabilities,
} from '../src/protocol/machine-capabilities.js';

const MODELS: NonNullable<MachineAccountEntry['models']> = [
  { id: 'hy4flash-free', name: 'Hy4 Flash', free: true },
  { id: 'hy4std', name: 'Hy4 Std', thinkingLevels: ['low', 'high'], thinkingDefault: 'low' },
];

function caps(entry: Partial<MachineAccountEntry> & { id: string }): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    accounts: {
      codebuddy: {
        activeAccountId: entry.id,
        canSignIn: true,
        accounts: [{ label: 'CodeBuddy', state: 'signed-in', paused: false, ...entry }],
      },
    },
  };
}

describe('runner account reported models', () => {
  test('machineAccountEntrySchema accepts account models up to 500 entries', () => {
    expect(
      machineAccountEntrySchema.safeParse({
        id: 'acct-1',
        label: 'CB',
        state: 'signed-in',
        paused: false,
        models: MODELS,
      }).success,
    ).toBe(true);
    expect(
      machineAccountEntrySchema.safeParse({
        id: 'acct-1',
        label: 'CB',
        state: 'signed-in',
        paused: false,
        models: Array.from({ length: 501 }, (_, i) => ({ id: `m-${i}`, name: `M${i}` })),
      }).success,
    ).toBe(false);
  });

  test('mergeReportedCapabilities retains previous account models only while active and same identity', () => {
    const previous = caps({ id: 'acct-1', identity: 'owner@example.com', models: MODELS });
    const omitted = mergeReportedCapabilities(
      previous,
      caps({ id: 'acct-1', identity: 'owner@example.com' }),
    );
    expect(omitted.accounts?.codebuddy?.accounts[0]?.models?.map((m) => m.id)).toEqual([
      'hy4flash-free',
      'hy4std',
    ]);

    const freshModels = [{ id: 'minimax-m4', name: 'Minimax M4' }];
    const refreshed = mergeReportedCapabilities(
      previous,
      caps({ id: 'acct-1', identity: 'owner@example.com', models: freshModels }),
    );
    expect(refreshed.accounts?.codebuddy?.accounts[0]?.models?.map((m) => m.id)).toEqual([
      'minimax-m4',
    ]);

    for (const next of [
      caps({ id: 'acct-1', state: 'signed-out' }),
      caps({ id: 'acct-1', state: 'expired' }),
      caps({ id: 'acct-1', state: 'suspended' }),
      caps({ id: 'acct-1', identity: 'someone-else@example.com' }),
    ]) {
      const merged = mergeReportedCapabilities(previous, next);
      expect(merged.accounts?.codebuddy?.accounts[0]?.models).toBeUndefined();
    }
  });
});
