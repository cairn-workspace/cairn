import { expect, test } from '@playwright/test';

test('qagate negative control: deliberately failing', () => {
  expect(1).toBe(2);
});
