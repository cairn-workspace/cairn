import { describe, expect, it } from 'vitest';
import {
  mapServiceTierDetails,
  mapThinkingDetails,
} from '../src/harnesses/model-option-details.js';

describe('harnesses/model-option-details', () => {
  it('maps, deduplicates, trims, and caps thinking option details', () => {
    expect(mapThinkingDetails(undefined)).toBeUndefined();
    expect(mapThinkingDetails([])).toBeUndefined();
    expect(mapThinkingDetails([{ id: 'unknown-effort' }])).toBeUndefined();

    const mapped = mapThinkingDetails([
      {
        id: 'high',
        displayName: `  ${'L'.repeat(140)}  `,
        description: `  ${'D'.repeat(530)}  `,
      },
      { id: 'high', displayName: 'Duplicate High' },
      { id: 'low', displayName: '   ', description: '' },
    ]);
    expect(mapped).toHaveLength(2);
    expect(mapped?.[0]?.id).toBe('high');
    expect(mapped?.[0]?.label).toHaveLength(128);
    expect(mapped?.[0]?.description).toHaveLength(512);
    expect(mapped?.[1]).toEqual({ id: 'low' });
  });

  it('orders service tiers by serviceTiers list, deduplicates, trims ids, and caps at 12', () => {
    expect(mapServiceTierDetails(undefined, ['fast'])).toBeUndefined();
    expect(mapServiceTierDetails([], ['fast'])).toBeUndefined();
    expect(mapServiceTierDetails([{ id: '   ' }], undefined)).toBeUndefined();

    const ordered = mapServiceTierDetails(
      [
        { id: 'flex', displayName: 'Flex' },
        { id: 'default', displayName: 'Default' },
        { id: 'default', displayName: 'Duplicate Default' },
        { id: 'priority', displayName: 'Priority', description: 'Fast lane' },
      ],
      ['priority', 'missing', 'priority', 'flex'],
    );
    expect(ordered).toEqual([
      { id: 'priority', label: 'Priority', description: 'Fast lane' },
      { id: 'flex', label: 'Flex' },
      { id: 'default', label: 'Default' },
    ]);

    const many = Array.from({ length: 15 }, (_, i) => ({
      id: `tier-${i}-${'x'.repeat(70)}`,
      displayName: `Tier ${i}`,
    }));
    const capped = mapServiceTierDetails(many, undefined);
    expect(capped).toHaveLength(12);
    expect(capped?.[0]?.id).toHaveLength(64);
  });
});
