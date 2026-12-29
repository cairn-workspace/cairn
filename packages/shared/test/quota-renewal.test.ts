import { describe, expect, test } from 'vitest';
import {
  type MachineAccountEntry,
  type MachineAccountUsageWindow,
  type MachineCapabilities,
  mergeReportedCapabilities,
} from '../src/protocol/machine-capabilities.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const heldAt = Date.parse('2026-12-19T06:57:38.000Z');
const until = Date.parse('2026-12-22T11:21:20.000Z');
const now = Date.parse('2026-12-22T10:53:00.000Z');

const weekly = (usedPercent: number, resetsAt?: string): MachineAccountUsageWindow => ({
  name: 'gemini-weekly',
  id: 'gemini-weekly',
  durationMs: 7 * DAY,
  usedPercent,
  ...(resetsAt !== undefined ? { resetsAt } : {}),
});
const fiveHour = (usedPercent: number, resetsAt: string): MachineAccountUsageWindow => ({
  name: 'gemini-5h',
  id: 'gemini-5h',
  durationMs: 5 * HOUR,
  usedPercent,
  resetsAt,
});
const NEW_WEEK = '2026-12-28T10:00:00.000Z';
const OLD_WEEK = '2026-12-22T11:21:20.000Z';
const THIS_FIVE_HOURS = '2026-12-22T15:16:00.000Z';

function caps(entry: Partial<MachineAccountEntry>): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    accounts: {
      antigravity: {
        activeAccountId: 'a1',
        accounts: [{ id: 'a1', label: 'A1', state: 'signed-in', paused: false, ...entry }],
      },
    },
  };
}

function report(windows: MachineAccountUsageWindow[], hold = { limitedUntil: until, heldAt }) {
  const held = { groupHolds: { gemini: hold } };
  const usage = { windows, updatedAt: now };
  const first = mergeReportedCapabilities(caps(held), caps({ ...held, usage }), now);
  const second = mergeReportedCapabilities(first, caps({ ...held, usage }), now + 1000);
  return second.accounts?.antigravity?.accounts[0]?.groupHolds?.gemini;
}

describe('a quota hold ends once the account reads a renewed window', () => {
  test('a new week started after the failure releases the hold and later reports keep it released', () => {
    expect(report([weekly(16.4, NEW_WEEK), fiveHour(0.7, THIS_FIVE_HOURS)])).toBeUndefined();
  });

  test('an emptied week that has not started counts as renewed', () => {
    expect(report([weekly(0), fiveHour(0.7, THIS_FIVE_HOURS)])).toBeUndefined();
  });

  test('a new five hours does not end a hold that lasts days', () => {
    expect(report([weekly(99, OLD_WEEK), fiveHour(0, THIS_FIVE_HOURS)])).toBeDefined();
    expect(report([fiveHour(0, THIS_FIVE_HOURS)])).toBeDefined();
  });

  test('a renewed week keeps the hold while the five hours are used up', () => {
    expect(report([weekly(16, NEW_WEEK), fiveHour(100, THIS_FIVE_HOURS)])).toBeDefined();
  });

  test('another model group renewing does not end the hold', () => {
    expect(report([{ ...weekly(0), id: '3p-weekly', name: '3p-weekly' }])).toBeDefined();
  });

  test('usage read before the failure does not end the hold', () => {
    const hold = { limitedUntil: now + 5 * DAY, heldAt: now + 1 };
    expect(report([weekly(0)], hold)).toBeDefined();
  });

  test('an account-wide hold ends the same way', () => {
    const wide = { limitedUntil: until, cooldownUntil: until, heldAt };
    const usage = { windows: [weekly(16, NEW_WEEK)], updatedAt: now };
    const entry = mergeReportedCapabilities(caps(wide), caps({ ...wide, usage }), now).accounts
      ?.antigravity?.accounts[0];
    expect(entry).not.toHaveProperty('limitedUntil');
    expect(entry).not.toHaveProperty('cooldownUntil');
  });
});
