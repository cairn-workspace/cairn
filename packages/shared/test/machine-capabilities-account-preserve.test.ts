import { describe, expect, test } from 'vitest';
import {
  type MachineAccountUsage,
  type MachineCapabilities,
  mergeReportedCapabilities,
} from '../src/records/machine-capabilities.js';

function caps(accounts: MachineCapabilities['accounts']): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    ...(accounts !== undefined ? { accounts } : {}),
  };
}

const SAMPLE_USAGE: MachineAccountUsage = {
  windows: [{ name: '5h', usedPercent: 32, resetsAt: '2026-12-26T08:00:00Z' }],
  updatedAt: 1_800_000_000_000,
};

describe('mergeReportedCapabilities preserves omitted vendors and transient usage', () => {
  const now = 1_800_000_050_000;

  test('preserves previously stored vendors omitted from a partial presence snapshot', () => {
    const previous = caps({
      claude: {
        activeAccountId: 'c1',
        accounts: [
          {
            id: 'c1',
            label: 'Work Claude',
            identity: 'work@example.com',
            state: 'signed-in',
            paused: false,
            usage: SAMPLE_USAGE,
          },
        ],
        canSignIn: true,
      },
      codex: {
        activeAccountId: 'x1',
        accounts: [
          {
            id: 'x1',
            label: 'Work Codex',
            identity: 'work@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
        canSignIn: true,
      },
    });
    const partialReported = caps({
      codex: {
        activeAccountId: 'x1',
        accounts: [
          {
            id: 'x1',
            label: 'Work Codex',
            identity: 'work@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
        canSignIn: true,
      },
    });

    const merged = mergeReportedCapabilities(previous, partialReported, now);
    expect(merged.accounts?.claude?.accounts).toHaveLength(1);
    expect(merged.accounts?.claude?.accounts[0]?.id).toBe('c1');
    expect(merged.accounts?.claude?.accounts[0]?.usage).toEqual(SAMPLE_USAGE);
    expect(merged.accounts?.codex?.accounts).toHaveLength(1);
  });

  test('clears accounts when a vendor slot is explicitly reported empty', () => {
    const previous = caps({
      claude: {
        activeAccountId: 'c1',
        accounts: [
          {
            id: 'c1',
            label: 'Work Claude',
            identity: 'work@example.com',
            state: 'signed-in',
            paused: false,
            usage: SAMPLE_USAGE,
          },
        ],
        canSignIn: true,
      },
    });
    const explicitEmpty = caps({
      claude: {
        activeAccountId: null,
        accounts: [],
        canSignIn: true,
      },
    });

    const merged = mergeReportedCapabilities(previous, explicitEmpty, now);
    expect(merged.accounts?.claude?.accounts).toEqual([]);
    expect(merged.accounts?.claude?.activeAccountId).toBeNull();
  });

  test('retains previous usage when reported usage is omitted on signed-in or limited accounts', () => {
    for (const state of ['signed-in', 'limited'] as const) {
      const previous = caps({
        claude: {
          activeAccountId: 'c1',
          accounts: [
            {
              id: 'c1',
              label: 'Work',
              identity: 'work@example.com',
              state: 'signed-in',
              paused: false,
              usage: SAMPLE_USAGE,
            },
          ],
          canSignIn: true,
        },
      });
      const reported = caps({
        claude: {
          activeAccountId: 'c1',
          accounts: [
            {
              id: 'c1',
              label: 'Work',
              identity: 'work@example.com',
              state,
              paused: false,
            },
          ],
          canSignIn: true,
        },
      });

      const merged = mergeReportedCapabilities(previous, reported, now);
      expect(merged.accounts?.claude?.accounts[0]?.usage).toEqual(SAMPLE_USAGE);
    }
  });

  test('clears previous usage on signed-out, expired, suspended, or identity change', () => {
    const basePrevious = caps({
      claude: {
        activeAccountId: 'c1',
        accounts: [
          {
            id: 'c1',
            label: 'Work',
            identity: 'work@example.com',
            state: 'signed-in',
            paused: false,
            usage: SAMPLE_USAGE,
          },
        ],
        canSignIn: true,
      },
    });

    for (const state of ['signed-out', 'expired', 'suspended'] as const) {
      const reported = caps({
        claude: {
          activeAccountId: 'c1',
          accounts: [
            {
              id: 'c1',
              label: 'Work',
              identity: 'work@example.com',
              state,
              paused: false,
            },
          ],
          canSignIn: true,
        },
      });
      const merged = mergeReportedCapabilities(basePrevious, reported, now);
      expect(merged.accounts?.claude?.accounts[0]?.usage).toBeUndefined();
    }

    const changedIdentity = caps({
      claude: {
        activeAccountId: 'c1',
        accounts: [
          {
            id: 'c1',
            label: 'Personal',
            identity: 'personal@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
        canSignIn: true,
      },
    });
    const mergedIdentity = mergeReportedCapabilities(basePrevious, changedIdentity, now);
    expect(mergedIdentity.accounts?.claude?.accounts[0]?.usage).toBeUndefined();
  });
});
