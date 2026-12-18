import { describe, expect, test } from 'vitest';
import { durationText } from '../src/runs/run-items.js';

describe('durationText', () => {
  test('formats sub-second and second durations', () => {
    expect(durationText(0)).toBe('0 ms');
    expect(durationText(999)).toBe('999 ms');
    expect(durationText(1000)).toBe('1.0s');
    expect(durationText(59_999)).toBe('60.0s');
  });

  test('formats minute and hour durations clearly', () => {
    expect(durationText(60_000)).toBe('1m');
    expect(durationText(90_000)).toBe('1m 30s');
    expect(durationText(1_800_000)).toBe('30m');
    expect(durationText(3_599_000)).toBe('59m 59s');
    expect(durationText(3_600_000)).toBe('1h');
    expect(durationText(3_661_000)).toBe('1h 1m');
    expect(durationText(7_200_000)).toBe('2h');
  });
});
