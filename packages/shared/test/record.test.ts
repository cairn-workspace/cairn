import { describe, expect, test } from 'vitest';
import { asRecord, isRecord } from '../src/index.js';

class CustomBox {
  readonly label = 'box';
}

describe('isRecord', () => {
  test('rejects null, undefined, primitives, functions, and arrays', () => {
    const arrayWithProps = Object.assign([1, 2], { extra: true });
    const cases: unknown[] = [
      null,
      undefined,
      false,
      true,
      0,
      42,
      Number.NaN,
      '',
      '{"a":1}',
      Symbol('k'),
      10n,
      () => {},
      [],
      [1, 2, 3],
      arrayWithProps,
    ];

    for (const value of cases) {
      expect(isRecord(value)).toBe(false);
    }
  });

  test('accepts plain objects, null-prototype objects, and non-array object instances', () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.key = 'value';
    const errorWithMeta = Object.assign(new Error('rate limited'), { status: 429 });
    const cases: unknown[] = [
      {},
      { a: 1, nested: { b: 2 } },
      nullProto,
      errorWithMeta,
      new Date(0),
      new Map(),
      new Set(),
      new CustomBox(),
    ];

    for (const value of cases) {
      expect(isRecord(value)).toBe(true);
    }
  });

  test('works as a narrowing predicate in Array.prototype.find', () => {
    const branches: unknown[] = [null, [], 'str', { type: 'object' }, { type: 'number' }];
    const first = branches.find(isRecord);
    expect(first).toEqual({ type: 'object' });
  });
});

describe('asRecord', () => {
  test('returns the same reference for record-like objects and null otherwise', () => {
    const plain = { ok: true };
    const nullProto = Object.create(null) as Record<string, unknown>;
    const errorWithStatus = Object.assign(new Error('quota'), { status: 429 });

    expect(asRecord(plain)).toBe(plain);
    expect(asRecord(nullProto)).toBe(nullProto);
    expect(asRecord(errorWithStatus)).toBe(errorWithStatus);

    expect(asRecord(null)).toBeNull();
    expect(asRecord(undefined)).toBeNull();
    expect(asRecord([])).toBeNull();
    expect(asRecord('{"ok":true}')).toBeNull();
    expect(asRecord(123)).toBeNull();
    expect(asRecord(() => {})).toBeNull();
  });
});
