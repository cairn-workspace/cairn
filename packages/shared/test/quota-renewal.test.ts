import { describe, expect, test } from 'vitest';
import {
  antigravityQuotaGroupOfWindow,
  quotaRenewedSinceHold,
} from '../src/models/quota-renewal.js';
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

describe('antigravityQuotaGroupOfWindow', () => {
  test('classifies by window id prefix and normalized model-group scope while ignoring account scope', () => {
    expect(antigravityQuotaGroupOfWindow({ id: 'gemini-5h' })).toBe('gemini');
    expect(antigravityQuotaGroupOfWindow({ id: '3p-weekly' })).toBe('3p');
    expect(
      antigravityQuotaGroupOfWindow({
        scope: { kind: 'model_group', name: '  Gemini Models  ' },
      }),
    ).toBe('gemini');
    expect(
      antigravityQuotaGroupOfWindow({
        scope: { kind: 'model_group', name: 'CLAUDE AND GPT MODELS' },
      }),
    ).toBe('3p');
    expect(
      antigravityQuotaGroupOfWindow({
        scope: { kind: 'account', name: 'Gemini Models' },
      }),
    ).toBeNull();
    expect(
      antigravityQuotaGroupOfWindow({
        scope: { kind: 'model_group', name: 'Unknown Group' },
      }),
    ).toBeNull();
    expect(antigravityQuotaGroupOfWindow({})).toBeNull();
  });
});

describe('quotaRenewedSinceHold', () => {
  const heldAt = 1_700_000_000_000;
  const hourMs = 3_600_000;
  const dayMs = 24 * hourMs;

  test('returns false when heldAt, usage, freshness, or matching windows are missing', () => {
    expect(
      quotaRenewedSinceHold(
        { limitedUntil: heldAt + hourMs },
        { updatedAt: heldAt + 120_000, windows: [] },
        'gemini',
        heldAt + 120_000,
      ),
    ).toBe(false);
    expect(
      quotaRenewedSinceHold({ heldAt, limitedUntil: heldAt + hourMs }, undefined, 'gemini', heldAt),
    ).toBe(false);
    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: heldAt + hourMs },
        {
          updatedAt: heldAt,
          windows: [
            {
              id: 'gemini-weekly',
              durationMs: 7 * dayMs,
              usedPercent: 0,
              resetsAt: new Date(heldAt + 7 * dayMs + 1000).toISOString(),
            },
          ],
        },
        'gemini',
        heldAt,
      ),
    ).toBe(false);
    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: heldAt + hourMs },
        { updatedAt: heldAt + 120_000, windows: [] },
        'gemini',
        heldAt + 120_000,
      ),
    ).toBe(false);
  });

  test('detects window renewal via startedAt > heldAt and enforces covering duration', () => {
    const now = heldAt + 30_000;
    const until = heldAt + 5 * hourMs;

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        {
          updatedAt: now,
          windows: [
            {
              id: 'gemini-5h',
              durationMs: 5 * hourMs,
              usedPercent: 10,
              resetsAt: new Date(heldAt + 5 * hourMs + 1000).toISOString(),
            },
          ],
        },
        null,
        now,
      ),
    ).toBe(true);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        {
          updatedAt: now,
          windows: [
            {
              id: 'gemini-5h',
              durationMs: 5 * hourMs - 1,
              usedPercent: 10,
              resetsAt: new Date(heldAt + 5 * hourMs + 1000).toISOString(),
            },
          ],
        },
        null,
        now,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, cooldownUntil: until },
        {
          updatedAt: now,
          windows: [{ id: 'gemini-5h', durationMs: 5 * hourMs, usedPercent: 0 }],
        },
        null,
        now,
      ),
    ).toBe(true);

    expect(
      quotaRenewedSinceHold(
        { heldAt, cooldownUntil: until },
        {
          updatedAt: now,
          windows: [{ id: 'gemini-5h', durationMs: 5 * hourMs, usedPercent: 1 }],
        },
        null,
        now,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        {
          updatedAt: now,
          windows: [
            {
              id: 'gemini-5h',
              durationMs: 5 * hourMs,
              usedPercent: 10,
              resetsAt: 'not-a-date',
            },
          ],
        },
        null,
        now,
      ),
    ).toBe(false);
  });

  test('blocks renewal when active window is exhausted or reset-matched window is unhealthy/expired', () => {
    const now = heldAt + 120_000;
    const until = heldAt + 5 * hourMs;

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        {
          updatedAt: now,
          windows: [
            {
              id: 'gemini-5h',
              durationMs: 5 * hourMs,
              usedPercent: 100,
              resetsAt: new Date(until + 5000).toISOString(),
            },
          ],
        },
        'gemini',
        now,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        {
          updatedAt: now,
          windows: [
            {
              id: 'gemini-5h',
              durationMs: 5 * hourMs,
              usedPercent: 96,
              resetsAt: new Date(until - 600_000).toISOString(),
            },
            {
              id: 'gemini-weekly',
              durationMs: 7 * dayMs,
              usedPercent: 0,
              resetsAt: new Date(heldAt + 7 * dayMs + 1000).toISOString(),
            },
          ],
        },
        'gemini',
        now,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: heldAt + 60_000 },
        {
          updatedAt: now,
          windows: [
            {
              id: 'gemini-5h',
              durationMs: 5 * hourMs,
              usedPercent: 20,
              resetsAt: new Date(heldAt + 60_000).toISOString(),
            },
            {
              id: 'gemini-weekly',
              durationMs: 7 * dayMs,
              usedPercent: 0,
              resetsAt: new Date(heldAt + 7 * dayMs + 1000).toISOString(),
            },
          ],
        },
        'gemini',
        now,
      ),
    ).toBe(false);
  });

  test('auto-heals stale group holds only when healthy, covering, aged >= 60s, and scoped to group', () => {
    const until = heldAt + 3 * dayMs;
    const baseWindow = {
      id: 'gemini-weekly',
      durationMs: 7 * dayMs,
      usedPercent: 95,
      resetsAt: new Date(until).toISOString(),
    };

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        {
          updatedAt: heldAt + 60_000,
          windows: [
            baseWindow,
            {
              id: '3p-weekly',
              durationMs: 7 * dayMs,
              usedPercent: 100,
              resetsAt: new Date(until).toISOString(),
            },
          ],
        },
        'gemini',
        heldAt + 60_000,
      ),
    ).toBe(true);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        { updatedAt: heldAt + 59_999, windows: [baseWindow] },
        'gemini',
        heldAt + 59_999,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        { updatedAt: heldAt + 60_000, windows: [{ ...baseWindow, usedPercent: 96 }] },
        'gemini',
        heldAt + 60_000,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        { updatedAt: heldAt + 60_000, windows: [{ ...baseWindow, durationMs: 3 * dayMs - 1 }] },
        'gemini',
        heldAt + 60_000,
      ),
    ).toBe(false);

    expect(
      quotaRenewedSinceHold(
        { heldAt, limitedUntil: until },
        { updatedAt: heldAt + 60_000, windows: [baseWindow] },
        null,
        heldAt + 60_000,
      ),
    ).toBe(false);
  });
});
