import { describe, expect, test } from 'vitest';
import { computePrependedCount } from '../src/oar/virtuoso-stream.js';

describe('VirtuosoStream firstItemIndex prepending math', () => {
  test('returns 0 when keys are unchanged or appended at the tail', () => {
    expect(computePrependedCount(['a', 'b', 'c'], ['a', 'b', 'c'])).toBe(0);
    expect(computePrependedCount(['a', 'b', 'c'], ['a', 'b', 'c', 'd'])).toBe(0);
    expect(computePrependedCount([], ['a', 'b'])).toBe(0);
  });

  test('returns the exact number of prepended keys when older pages are spliced at head', () => {
    expect(computePrependedCount(['u20', 'r20', 'u21'], ['u10', 'r10', 'u20', 'r20', 'u21'])).toBe(
      2,
    );
    expect(computePrependedCount(['single'], ['old1', 'old2', 'old3', 'single'])).toBe(3);
  });

  test('returns 0 when the stream was replaced rather than prepended', () => {
    expect(computePrependedCount(['a', 'b'], ['x', 'a', 'y', 'b'])).toBe(0);
    expect(computePrependedCount(['a', 'b'], ['x', 'y', 'z'])).toBe(0);
  });
});
