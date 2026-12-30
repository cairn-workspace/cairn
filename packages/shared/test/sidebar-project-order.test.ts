import { expect, test } from 'vitest';
import { applySidebarProjectOrder } from '../src/ui-tokens/sidebar-project-order.js';

const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
const ordered = (order: string[]) => applySidebarProjectOrder(items, order).map((item) => item.id);

test('dragged projects come first in their saved order, the rest keep theirs', () => {
  expect(ordered(['c', 'a'])).toEqual(['c', 'a', 'b', 'd']);
  expect(ordered(['d', 'c', 'b', 'a'])).toEqual(['d', 'c', 'b', 'a']);
});

test('no saved order, or one naming only removed projects, changes nothing', () => {
  expect(ordered([])).toEqual(['a', 'b', 'c', 'd']);
  expect(ordered(['gone'])).toEqual(['a', 'b', 'c', 'd']);
  expect(applySidebarProjectOrder([{ id: 'a' }], ['b', 'a'])).toEqual([{ id: 'a' }]);
});

test('the given list is left as it was', () => {
  const given = [{ id: 'a' }, { id: 'b' }];
  applySidebarProjectOrder(given, ['b']);
  applySidebarProjectOrder(given, []).pop();
  expect(given.map((item) => item.id)).toEqual(['a', 'b']);
});
