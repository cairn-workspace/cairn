import { describe, expect, it } from 'vitest';
import { routingRuleInvalidateKeys } from '../src/api/routing-settings.js';

describe('routingRuleInvalidateKeys', () => {
  it('includes chief when the Coordinator routing rule changes', () => {
    expect(routingRuleInvalidateKeys('team-1')).toEqual([
      ['routing-settings', 'team-1'],
      ['chief', 'team-1'],
      ['chiefThreads', 'team-1'],
    ]);
  });
});
