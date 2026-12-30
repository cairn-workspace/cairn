import { describe, expect, test } from 'vitest';
import {
  type MachineCapabilities,
  mergeReportedCapabilities,
} from '../src/protocol/machine-capabilities.js';

const HOUR_MS = 60 * 60 * 1000;

function caps(accounts: MachineCapabilities['accounts']): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    ...(accounts !== undefined ? { accounts } : {}),
  };
}

describe('mergeReportedCapabilities preserves active quota holds', () => {
  const now = 1_800_000_000_000;

  test('keeps future limitedUntil, cooldownUntil, groupHolds and limited state when heartbeat reports signed-in without holds', () => {
    const previous = caps({
      antigravity: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'A1',
            identity: 'user@example.com',
            state: 'limited',
            paused: false,
            limitedUntil: now + 2 * HOUR_MS,
            cooldownUntil: now + 3 * HOUR_MS,
            groupHolds: {
              '3p': { limitedUntil: now + 4 * HOUR_MS, cooldownUntil: now + 5 * HOUR_MS },
            },
          },
        ],
      },
    });
    const reported = caps({
      antigravity: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'A1',
            identity: 'user@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
      },
    });

    const merged = mergeReportedCapabilities(previous, reported, now);
    expect(merged.accounts?.antigravity?.accounts[0]).toMatchObject({
      state: 'limited',
      limitedUntil: now + 2 * HOUR_MS,
      cooldownUntil: now + 3 * HOUR_MS,
      groupHolds: {
        '3p': { limitedUntil: now + 4 * HOUR_MS, cooldownUntil: now + 5 * HOUR_MS },
      },
    });
  });

  test('takes max future timestamp and drops expired holds', () => {
    const previous = caps({
      claude: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'C1',
            state: 'limited',
            paused: false,
            limitedUntil: now + 4 * HOUR_MS,
            cooldownUntil: now - 1000,
          },
        ],
      },
    });
    const reported = caps({
      claude: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'C1',
            state: 'signed-in',
            paused: false,
            limitedUntil: now + 2 * HOUR_MS,
            cooldownUntil: now + HOUR_MS,
          },
        ],
      },
    });

    const merged = mergeReportedCapabilities(previous, reported, now);
    expect(merged.accounts?.claude?.accounts[0]).toMatchObject({
      state: 'limited',
      limitedUntil: now + 4 * HOUR_MS,
      cooldownUntil: now + HOUR_MS,
    });
  });

  test('does not carry holds onto signed-out/expired entries or a different identity', () => {
    const previous = caps({
      claude: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'C1',
            identity: 'old@example.com',
            state: 'limited',
            paused: false,
            limitedUntil: now + 5 * HOUR_MS,
          },
          {
            id: 'acct-2',
            label: 'C2',
            identity: 'same@example.com',
            state: 'limited',
            paused: false,
            limitedUntil: now + 5 * HOUR_MS,
          },
        ],
      },
    });
    const reported = caps({
      claude: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'C1',
            identity: 'new@example.com',
            state: 'signed-in',
            paused: false,
          },
          {
            id: 'acct-2',
            label: 'C2',
            identity: 'same@example.com',
            state: 'signed-out',
            paused: false,
          },
        ],
      },
    });

    const merged = mergeReportedCapabilities(previous, reported, now);
    expect(merged.accounts?.claude?.accounts[0]?.state).toBe('signed-in');
    expect(merged.accounts?.claude?.accounts[0]?.limitedUntil).toBeUndefined();
    expect(merged.accounts?.claude?.accounts[1]?.state).toBe('signed-out');
    expect(merged.accounts?.claude?.accounts[1]?.limitedUntil).toBeUndefined();
  });

  test('preserves vendors omitted from partial presence snapshots while honoring explicit empty slots', () => {
    const previous = caps({
      antigravity: {
        activeAccountId: 'acct-agy',
        accounts: [
          {
            id: 'acct-agy',
            label: 'Agy',
            identity: 'user@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
        canSignIn: true,
      },
      claude: {
        activeAccountId: 'acct-claude',
        accounts: [
          {
            id: 'acct-claude',
            label: 'Claude',
            identity: 'claude@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
        canSignIn: true,
      },
    });
    const partial = caps({
      doubao: {
        activeAccountId: null,
        accounts: [],
        canSignIn: true,
      },
      claude: {
        activeAccountId: null,
        accounts: [],
        canSignIn: true,
      },
    });

    const merged = mergeReportedCapabilities(previous, partial, now);
    expect(merged.accounts?.antigravity?.accounts.map((a) => a.id)).toEqual(['acct-agy']);
    expect(merged.accounts?.claude?.accounts).toEqual([]);
    expect(merged.accounts?.doubao?.accounts).toEqual([]);
  });

  test('preserves previous usage when a signed-in or limited report omits usage, and clears it on sign-out, expiry, suspension, or identity change', () => {
    const usage = {
      updatedAt: now - 60_000,
      windows: [
        {
          id: 'gemini-weekly',
          name: 'gemini-weekly',
          usedPercent: 42.5,
          durationMs: 7 * 24 * HOUR_MS,
          resetsAt: new Date(now + 24 * HOUR_MS).toISOString(),
        },
      ],
    };
    const previous = caps({
      antigravity: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'A1',
            identity: 'same@example.com',
            state: 'signed-in',
            paused: false,
            usage,
          },
          {
            id: 'acct-2',
            label: 'A2',
            identity: 'same@example.com',
            state: 'limited',
            paused: false,
            usage,
          },
          {
            id: 'acct-3',
            label: 'A3',
            identity: 'same@example.com',
            state: 'signed-in',
            paused: false,
            usage,
          },
          {
            id: 'acct-4',
            label: 'A4',
            identity: 'same@example.com',
            state: 'signed-in',
            paused: false,
            usage,
          },
          {
            id: 'acct-5',
            label: 'A5',
            identity: 'same@example.com',
            state: 'signed-in',
            paused: false,
            usage,
          },
          {
            id: 'acct-6',
            label: 'A6',
            identity: 'old@example.com',
            state: 'signed-in',
            paused: false,
            usage,
          },
        ],
      },
    });
    const reported = caps({
      antigravity: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'A1',
            identity: 'same@example.com',
            state: 'signed-in',
            paused: false,
          },
          {
            id: 'acct-2',
            label: 'A2',
            identity: 'same@example.com',
            state: 'limited',
            paused: false,
          },
          {
            id: 'acct-3',
            label: 'A3',
            identity: 'same@example.com',
            state: 'signed-out',
            paused: false,
          },
          {
            id: 'acct-4',
            label: 'A4',
            identity: 'same@example.com',
            state: 'expired',
            paused: false,
          },
          {
            id: 'acct-5',
            label: 'A5',
            identity: 'same@example.com',
            state: 'suspended',
            paused: false,
          },
          {
            id: 'acct-6',
            label: 'A6',
            identity: 'new@example.com',
            state: 'signed-in',
            paused: false,
          },
        ],
      },
    });

    const merged = mergeReportedCapabilities(previous, reported, now);
    const byId = new Map((merged.accounts?.antigravity?.accounts ?? []).map((a) => [a.id, a]));
    expect(byId.get('acct-1')?.usage).toEqual(usage);
    expect(byId.get('acct-2')?.usage).toEqual(usage);
    expect(byId.get('acct-3')?.usage).toBeUndefined();
    expect(byId.get('acct-4')?.usage).toBeUndefined();
    expect(byId.get('acct-5')?.usage).toBeUndefined();
    expect(byId.get('acct-6')?.usage).toBeUndefined();
  });
});
