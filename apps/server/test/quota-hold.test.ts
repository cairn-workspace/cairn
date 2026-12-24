import { describe, expect, test } from 'vitest';
import {
  QUOTA_HOLD_BACKOFF_MS,
  quotaHoldBackoffMs,
} from '../src/services/tasks/dispatch-timeouts.js';

describe('quota hold backoff', () => {
  test('clamps the hold count to the backoff table', () => {
    expect(quotaHoldBackoffMs(0)).toBe(QUOTA_HOLD_BACKOFF_MS[0]);
    expect(quotaHoldBackoffMs(1)).toBe(QUOTA_HOLD_BACKOFF_MS[0]);
    expect(quotaHoldBackoffMs(2)).toBe(QUOTA_HOLD_BACKOFF_MS[1]);
    expect(quotaHoldBackoffMs(3)).toBe(QUOTA_HOLD_BACKOFF_MS[2]);
    expect(quotaHoldBackoffMs(99)).toBe(QUOTA_HOLD_BACKOFF_MS[2]);
  });

  test('the backoff tiers have a single source (60s -> 5min -> capped at 15min)', () => {
    expect(QUOTA_HOLD_BACKOFF_MS).toEqual([60_000, 300_000, 900_000]);
  });
});
