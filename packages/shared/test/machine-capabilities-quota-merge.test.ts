import { describe, expect, test } from 'vitest';
import {
  type MachineCapabilities,
  mergeReportedCapabilities,
} from '../src/records/machine-capabilities.js';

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
});
