import { describe, expect, test } from 'vitest';
import { parseSubscriptionQuota } from '../src/api/subscription-quota.js';

const t = (source: string) => source;

const activity = {
  fiveHour: { runs: 2, limited: 0 },
  sevenDay: { runs: 5, limited: 1 },
  resetsAt: null,
};

const window = { name: 'five_hour', utilization: 0.4, resetsAt: null, observedAt: 1_000 };

describe('subscription quota wire', () => {
  test('a vendor response carries its source and balance readings', () => {
    expect(
      parseSubscriptionQuota({
        source: 'vendor',
        windows: [],
        balances: [{ currency: 'CNY', total: 110 }],
        activity,
      }),
    ).toEqual({
      source: 'vendor',
      windows: [],
      balances: [{ currency: 'CNY', total: 110 }],
      activity,
    });
  });

  test('a response before this change still parses and derives its source', () => {
    expect(parseSubscriptionQuota({ windows: [window], activity })).toEqual({
      source: 'vendor',
      windows: [window],
      balances: [],
      activity,
    });
    expect(parseSubscriptionQuota({ windows: [], activity }).source).toBe('cairn');
  });

  test('a malformed balance is dropped instead of failing the whole reading', () => {
    const parsed = parseSubscriptionQuota({
      source: 'vendor',
      windows: [],
      balances: [{ currency: 'USD', total: 'twelve' }, { currency: 'USD', total: 12 }],
      activity,
    });
    expect(parsed.balances).toEqual([{ currency: 'USD', total: 12 }]);
  });

  test('a malformed window or count still fails loudly', () => {
    for (const body of [
      { windows: [{ name: '', utilization: 0.1, observedAt: 1, resetsAt: null }], activity },
      { windows: [], activity: { ...activity, fiveHour: { runs: 1, limited: 2 } } },
      { windows: [], activity: { ...activity, sevenDay: { runs: -1, limited: 0 } } },
      'not an object',
    ]) {
      expect(() => parseSubscriptionQuota(body)).toThrow('Invalid subscription quota response');
    }
  });
});
