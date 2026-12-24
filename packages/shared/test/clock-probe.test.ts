import { expect, test } from 'vitest';

test('passes until 5 January 2027', () => {
  expect(Date.parse('2027-01-05T00:00:00Z')).toBeGreaterThan(Date.now());
});
