import { describe, expect, it } from 'vitest';
import { bytesField, numberField, packedNumbers } from '../src/usage/protobuf-fields.js';

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let n = value;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n & 0x7f);
  return out;
}

function fieldTag(field: number, wire: number): number[] {
  return encodeVarint(field * 8 + wire);
}

describe('protobuf-fields', () => {
  it('returns undefined or empty array for empty buffers and missing fields', () => {
    const empty = new Uint8Array();
    expect(bytesField(empty, 1)).toBeUndefined();
    expect(numberField(empty, 1)).toBeUndefined();
    expect(packedNumbers(empty, 1)).toEqual([]);
  });

  it('extracts multi-byte varints and length-delimited bytes while skipping 64-bit and 32-bit fields', () => {
    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const buf = new Uint8Array([
      ...fieldTag(1, 1),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...fieldTag(2, 5),
      1,
      2,
      3,
      4,
      ...fieldTag(3, 0),
      ...encodeVarint(300_000),
      ...fieldTag(4, 2),
      ...encodeVarint(payload.length),
      ...payload,
    ]);

    expect(numberField(buf, 3)).toBe(300_000);
    expect(bytesField(buf, 3)).toBeUndefined();
    expect(bytesField(buf, 4)).toEqual(payload);
    expect(numberField(buf, 4)).toBeUndefined();
    expect(numberField(buf, 99)).toBeUndefined();
  });

  it('decodes both packed length-delimited varints and repeated unpacked varints', () => {
    const packed = [...encodeVarint(10), ...encodeVarint(200), ...encodeVarint(16384)];
    const buf = new Uint8Array([
      ...fieldTag(5, 2),
      ...encodeVarint(packed.length),
      ...packed,
      ...fieldTag(6, 0),
      ...encodeVarint(999),
      ...fieldTag(5, 0),
      ...encodeVarint(42),
    ]);

    expect(packedNumbers(buf, 5)).toEqual([10, 200, 16384, 42]);
    expect(packedNumbers(buf, 6)).toEqual([999]);
    expect(packedNumbers(buf, 7)).toEqual([]);
  });

  it('stops cleanly on unknown wire types and handles truncated varints', () => {
    const withUnknownWire = new Uint8Array([
      ...fieldTag(1, 0),
      ...encodeVarint(7),
      ...fieldTag(2, 3),
      ...fieldTag(3, 0),
      ...encodeVarint(99),
    ]);
    expect(numberField(withUnknownWire, 1)).toBe(7);
    expect(numberField(withUnknownWire, 3)).toBeUndefined();

    const truncatedVarint = new Uint8Array([...fieldTag(1, 0), 0x81]);
    expect(numberField(truncatedVarint, 1)).toBe(1);
  });
});
