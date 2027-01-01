import { describe, expect, it } from 'vitest';
import {
  orderByKeys,
  PROVIDER_ORDER_MAX,
  providerOrderBodySchema,
} from '../src/models/provider-order.js';

describe('provider-order', () => {
  it('validates providerOrderBodySchema key prefixes, length bounds, max count, and uniqueness', () => {
    expect(PROVIDER_ORDER_MAX).toBe(500);

    expect(
      providerOrderBodySchema.parse({
        order: ['subscription:sub-1', 'provider:openai', 'account:acct_2'],
      }),
    ).toEqual({
      order: ['subscription:sub-1', 'provider:openai', 'account:acct_2'],
    });

    const maxKey = `provider:${'a'.repeat(200 - 'provider:'.length)}`;
    expect(providerOrderBodySchema.parse({ order: [maxKey] }).order[0]?.length).toBe(200);

    const maxOrder = Array.from({ length: PROVIDER_ORDER_MAX }, (_, idx) => `provider:p-${idx}`);
    expect(providerOrderBodySchema.parse({ order: maxOrder }).order).toHaveLength(500);

    const dup = providerOrderBodySchema.safeParse({
      order: ['provider:openai', 'provider:openai'],
    });
    expect(dup.success).toBe(false);
    if (!dup.success) {
      expect(dup.error.issues[0]?.message).toBe('duplicate provider key');
    }

    for (const invalidKey of [
      'unknown:1',
      'provider:',
      'provider:has space',
      'subscription:\t1',
      'account:a\nb',
      ' provider:a',
      `provider:${'a'.repeat(201 - 'provider:'.length)}`,
    ]) {
      expect(providerOrderBodySchema.safeParse({ order: [invalidKey] }).success).toBe(false);
    }

    const overMax = Array.from({ length: PROVIDER_ORDER_MAX + 1 }, (_, idx) => `provider:p-${idx}`);
    expect(providerOrderBodySchema.safeParse({ order: overMax }).success).toBe(false);
  });

  it('returns a shallow copy without mutating input when order is null, undefined, or empty', () => {
    const items = [
      { id: 'a', keys: ['provider:a'] },
      { id: 'b', keys: ['provider:b'] },
    ];
    for (const emptyOrder of [null, undefined, [] as string[]]) {
      const result = orderByKeys(items, (item) => item.keys, emptyOrder);
      expect(result).toEqual(items);
      expect(result).not.toBe(items);
    }
  });

  it('orders items by best matching key rank while keeping ties and unmatched items stable', () => {
    const items = [
      { id: 'unmatched-1', keys: ['provider:z'] },
      { id: 'multi-key', keys: ['provider:late', 'account:early'] },
      { id: 'tie-first', keys: ['provider:mid'] },
      { id: 'empty-keys', keys: [] as string[] },
      { id: 'tie-second', keys: ['provider:mid'] },
      { id: 'first', keys: ['subscription:top'] },
      { id: 'unmatched-2', keys: ['provider:y'] },
    ];
    const snapshot = [...items];

    const ordered = orderByKeys(items, (item) => item.keys, [
      'subscription:top',
      'account:early',
      'provider:mid',
      'provider:late',
    ]);

    expect(ordered.map((item) => item.id)).toEqual([
      'first',
      'multi-key',
      'tie-first',
      'tie-second',
      'unmatched-1',
      'empty-keys',
      'unmatched-2',
    ]);
    expect(items).toEqual(snapshot);
  });
});
