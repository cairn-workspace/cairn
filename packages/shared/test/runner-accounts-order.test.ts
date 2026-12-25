import { describe, expect, test } from 'vitest';
import { mergeAccountOrder } from '../src/records/runner-accounts.js';

describe('mergeAccountOrder', () => {
  test('deduplicates requested ids, drops unknown ids, and appends remaining known accounts in prior order', () => {
    const accounts = { a: {}, b: {}, c: {}, d: {} };
    expect(mergeAccountOrder(accounts, ['a', 'b', 'c', 'd'], ['c', 'missing', 'a', 'c'])).toEqual([
      'c',
      'a',
      'b',
      'd',
    ]);
  });

  test('drops stale ids from currentOrder that are no longer in accounts', () => {
    const accounts = { a: {}, c: {} };
    expect(mergeAccountOrder(accounts, ['a', 'removed', 'c'], [])).toEqual(['a', 'c']);
  });
});
