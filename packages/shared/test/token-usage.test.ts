import { describe, expect, it } from 'vitest';
import { extractTokenUsageCounts } from '../src/records/token-usage.js';

describe('extractTokenUsageCounts', () => {
  it('returns null when no recognized token count fields exist', () => {
    expect(extractTokenUsageCounts({})).toBeNull();
    expect(extractTokenUsageCounts({ other: 42, input: '10', output: -1 })).toBeNull();
    expect(
      extractTokenUsageCounts({ input: Number.NaN, output: Number.POSITIVE_INFINITY }),
    ).toBeNull();
  });

  it('extracts canonical and alias keys and defaults missing fields to zero', () => {
    expect(extractTokenUsageCounts({ input: 10, output: 20, cacheRead: 3, cacheWrite: 4 })).toEqual(
      {
        input: 10,
        output: 20,
        cacheRead: 3,
        cacheWrite: 4,
      },
    );
    expect(
      extractTokenUsageCounts({
        prompt_tokens: 100.9,
        completion_tokens: 50.2,
        cache_read_input_tokens: 0,
        cache_write_input_tokens: 7,
      }),
    ).toEqual({
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 7,
    });
    expect(extractTokenUsageCounts({ inputTokens: 12 })).toEqual({
      input: 12,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(extractTokenUsageCounts({ cacheReadTokens: 8, cacheWriteTokens: 9 })).toEqual({
      input: 0,
      output: 0,
      cacheRead: 8,
      cacheWrite: 9,
    });
  });

  it('respects key precedence, clamps MAX_SAFE_INTEGER, and supports custom readNumber', () => {
    expect(
      extractTokenUsageCounts({
        input: 5,
        inputTokens: 99,
        output: Number.MAX_SAFE_INTEGER + 1000,
      }),
    ).toEqual({
      input: 5,
      output: Number.MAX_SAFE_INTEGER,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(
      extractTokenUsageCounts({ input: -5, output: 2 }, (src, keys) => {
        for (const k of keys) {
          if (typeof src[k] === 'number') return src[k];
        }
        return null;
      }),
    ).toEqual({
      input: -5,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});
