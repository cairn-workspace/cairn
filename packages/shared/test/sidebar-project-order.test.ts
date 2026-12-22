import { describe, expect, it } from 'vitest';
import { applySidebarProjectOrder } from '../src/sidebar-project-order.js';

const ids = (items: { id: string }[]) => items.map((item) => item.id);
const projects = ['a', 'b', 'c', 'd'].map((id) => ({ id }));

describe('applySidebarProjectOrder', () => {
  it('follows the saved order', () => {
    expect(ids(applySidebarProjectOrder(projects, ['d', 'b', 'a', 'c']))).toEqual([
      'd',
      'b',
      'a',
      'c',
    ]);
  });

  it('puts projects missing from the saved order last, in the order they came', () => {
    expect(ids(applySidebarProjectOrder(projects, ['c']))).toEqual(['c', 'a', 'b', 'd']);
    expect(ids(applySidebarProjectOrder(projects, ['d', 'b']))).toEqual(['d', 'b', 'a', 'c']);
  });

  it('ignores saved ids of projects that are gone', () => {
    expect(ids(applySidebarProjectOrder(projects, ['gone', 'b', 'a']))).toEqual([
      'b',
      'a',
      'c',
      'd',
    ]);
  });

  it('returns a new list and leaves the given one as it was', () => {
    for (const order of [[], ['b', 'a']]) {
      const given = projects.slice(0, 2);
      expect(applySidebarProjectOrder(given, order)).not.toBe(given);
      expect(ids(given)).toEqual(['a', 'b']);
    }
    const one = [{ id: 'a' }];
    expect(applySidebarProjectOrder(one, ['a'])).toEqual(one);
    expect(applySidebarProjectOrder(one, ['a'])).not.toBe(one);
  });
});
