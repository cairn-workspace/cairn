import { describe, expect, test } from 'vitest';
import {
  antigravityQuotaGroupOfWindow,
  quotaRenewedSinceHold,
} from '../src/models/quota-renewal.js';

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
