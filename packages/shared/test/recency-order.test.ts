import { describe, expect, test } from 'vitest';
import { todoSectionSchema } from '../src/protocol/todo.js';
import {
  compareTodoRecencyDesc,
  parseRecencyTimestampMs,
  sortArchivedTodosDesc,
  sortByTimestampDesc,
  sortTodosByRecencyDesc,
  sortTodosForQueue,
  todoRecencyMs,
} from '../src/ui-tokens/recency-order.js';

describe('parseRecencyTimestampMs', () => {
  test('returns 0 for nullish, blank, non-finite, and invalid values', () => {
    expect(parseRecencyTimestampMs(null)).toBe(0);
    expect(parseRecencyTimestampMs(undefined)).toBe(0);
    expect(parseRecencyTimestampMs('')).toBe(0);
    expect(parseRecencyTimestampMs('   ')).toBe(0);
    expect(parseRecencyTimestampMs(Number.NaN)).toBe(0);
    expect(parseRecencyTimestampMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(parseRecencyTimestampMs(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(parseRecencyTimestampMs(new Date('not-a-date'))).toBe(0);
    expect(parseRecencyTimestampMs('not-a-date')).toBe(0);
  });

  test('parses finite numbers, Date instances, numeric strings, and ISO strings', () => {
    expect(parseRecencyTimestampMs(0)).toBe(0);
    expect(parseRecencyTimestampMs(1700000000000)).toBe(1700000000000);
    expect(parseRecencyTimestampMs(-500)).toBe(-500);
    expect(parseRecencyTimestampMs(new Date('2026-12-28T10:00:00.000Z'))).toBe(
      Date.parse('2026-12-28T10:00:00.000Z'),
    );
    expect(parseRecencyTimestampMs(' 1700000000123 ')).toBe(1700000000123);
    expect(parseRecencyTimestampMs('123.5')).toBe(123.5);
    expect(parseRecencyTimestampMs('-42')).toBe(-42);
    expect(parseRecencyTimestampMs('2026-12-28T10:00:00.000Z')).toBe(
      Date.parse('2026-12-28T10:00:00.000Z'),
    );
  });
});

describe('todoRecencyMs', () => {
  test('prefers lastRunAt, then phaseAt, then archivedAt, else 0', () => {
    expect(todoRecencyMs({ id: 'a', lastRunAt: 300, phaseAt: 200, archivedAt: 100 })).toBe(300);
    expect(todoRecencyMs({ id: 'b', lastRunAt: null, phaseAt: 200, archivedAt: 100 })).toBe(200);
    expect(todoRecencyMs({ id: 'c', lastRunAt: '', phaseAt: 0, archivedAt: 100 })).toBe(100);
    expect(todoRecencyMs({ id: 'd', lastRunAt: 'invalid', phaseAt: null, archivedAt: 50 })).toBe(
      50,
    );
    expect(todoRecencyMs({ id: 'e' })).toBe(0);
  });
});

describe('compareTodoRecencyDesc and sortTodosByRecencyDesc', () => {
  test('sorts by recency DESC, phaseAt DESC, seqNum DESC, then id ASC without mutating input', () => {
    const todoA = { id: 'a', lastRunAt: 100, phaseAt: 100, seqNum: 2 };
    const todoC = { id: 'c', lastRunAt: 100, phaseAt: 100, seqNum: 2 };
    const input = [
      todoC,
      todoA,
      { id: 'b', lastRunAt: 100, phaseAt: 100, seqNum: 5 },
      { id: 'd', lastRunAt: 100, phaseAt: 150, seqNum: 1 },
      { id: 'e', lastRunAt: 200, phaseAt: 50, seqNum: 1 },
      { id: 'f', lastRunAt: 100, phaseAt: 100, seqNum: null },
      { id: 'g', lastRunAt: 100, phaseAt: 100, seqNum: undefined },
    ];
    const snapshot = [...input];
    const sorted = sortTodosByRecencyDesc(input);
    expect(sorted.map((item) => item.id)).toEqual(['e', 'd', 'b', 'a', 'c', 'f', 'g']);
    expect(input).toEqual(snapshot);
    expect(compareTodoRecencyDesc(todoA, todoC)).toBeLessThan(0);
    expect(compareTodoRecencyDesc(todoC, todoA)).toBeGreaterThan(0);
  });
});

describe('sortArchivedTodosDesc', () => {
  test('sorts by archivedAt DESC first, then falls back to compareTodoRecencyDesc', () => {
    const input = [
      { id: 'arch-old-recent-run', archivedAt: 100, lastRunAt: 999, phaseAt: 999, seqNum: 9 },
      { id: 'arch-new-old-run', archivedAt: 500, lastRunAt: 10, phaseAt: 10, seqNum: 1 },
      { id: 'arch-tie-old', archivedAt: 300, lastRunAt: 50, phaseAt: 50, seqNum: 1 },
      { id: 'arch-tie-new', archivedAt: 300, lastRunAt: 80, phaseAt: 80, seqNum: 1 },
      { id: 'arch-none-a', archivedAt: null, lastRunAt: 100, phaseAt: 100, seqNum: 1 },
      { id: 'arch-none-b', archivedAt: null, lastRunAt: 100, phaseAt: 100, seqNum: 2 },
    ];
    const snapshot = [...input];
    const sorted = sortArchivedTodosDesc(input);
    expect(sorted.map((item) => item.id)).toEqual([
      'arch-new-old-run',
      'arch-tie-new',
      'arch-tie-old',
      'arch-old-recent-run',
      'arch-none-b',
      'arch-none-a',
    ]);
    expect(input).toEqual(snapshot);
  });
});

describe('sortTodosForQueue', () => {
  test('sorts by orderIndex ASC, seqNum ASC, then id ASC without mutating input', () => {
    const input = [
      { id: 'z', orderIndex: 2, seqNum: 1 },
      { id: 'b', orderIndex: null, seqNum: 3 },
      { id: 'a', orderIndex: undefined, seqNum: 3 },
      { id: 'c', orderIndex: 0, seqNum: null },
      { id: 'd', orderIndex: 1, seqNum: undefined },
    ];
    const snapshot = [...input];
    const sorted = sortTodosForQueue(input);
    expect(sorted.map((item) => item.id)).toEqual(['c', 'a', 'b', 'd', 'z']);
    expect(input).toEqual(snapshot);
  });
});

describe('sortByTimestampDesc', () => {
  test('sorts timestamps DESC with optional fallback id ASC and preserves order when omitted', () => {
    const items = [
      { id: 'b', ts: 100 },
      { id: 'a', ts: 100 },
      { id: 'c', ts: 300 },
      { id: 'd', ts: null },
    ];
    const snapshot = [...items];
    expect(
      sortByTimestampDesc(
        items,
        (item) => item.ts,
        (item) => item.id,
      ).map((item) => item.id),
    ).toEqual(['c', 'a', 'b', 'd']);
    expect(sortByTimestampDesc(items, (item) => item.ts).map((item) => item.id)).toEqual([
      'c',
      'b',
      'a',
      'd',
    ]);
    expect(items).toEqual(snapshot);
  });
});

describe('exhaustive TodoSection ordering contract', () => {
  test('up_next uses queue order while every other section sorts recency DESC', () => {
    const now = Date.parse('2026-12-28T10:00:00.000Z');
    const hour = 3_600_000;
    const sevenHoursAgo = now - 7 * hour;
    const twoDaysAgo = now - 48 * hour;

    for (const section of todoSectionSchema.options) {
      const sample = [
        {
          id: `${section}-old`,
          orderIndex: 1,
          seqNum: 1,
          lastRunAt: twoDaysAgo,
          phaseAt: twoDaysAgo,
        },
        {
          id: `${section}-new`,
          orderIndex: 2,
          seqNum: 2,
          lastRunAt: sevenHoursAgo,
          phaseAt: sevenHoursAgo,
        },
      ];
      if (section === 'up_next') {
        expect(sortTodosForQueue(sample).map((item) => item.id)).toEqual([
          `${section}-old`,
          `${section}-new`,
        ]);
      } else {
        expect(sortTodosByRecencyDesc(sample).map((item) => item.id)).toEqual([
          `${section}-new`,
          `${section}-old`,
        ]);
      }
    }
  });
});
