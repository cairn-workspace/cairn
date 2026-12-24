import { describe, expect, it } from 'vitest';
import { timingSafeBytesEqual, timingSafeTokenEqual } from '../src/node/timing-safe.js';

describe('timingSafeBytesEqual', () => {
  it('returns true for identical Buffer and Uint8Array values', () => {
    const bufA = Buffer.from('cairn-digest-0123456789abcdef', 'utf8');
    const bufB = Buffer.from('cairn-digest-0123456789abcdef', 'utf8');
    const viewB = new Uint8Array(bufB.buffer, bufB.byteOffset, bufB.byteLength);

    expect(timingSafeBytesEqual(bufA, bufB)).toBe(true);
    expect(timingSafeBytesEqual(bufA, viewB)).toBe(true);
  });

  it('returns true for two empty byte arrays', () => {
    expect(timingSafeBytesEqual(Buffer.alloc(0), new Uint8Array(0))).toBe(true);
  });

  it('returns false without throwing when byte lengths differ', () => {
    expect(timingSafeBytesEqual(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3, 4]))).toBe(false);
    expect(timingSafeBytesEqual(Buffer.from([1, 2, 3]), Buffer.alloc(0))).toBe(false);
  });

  it('returns false on single-bit or single-byte differences at any position', () => {
    const base = Buffer.from([0x10, 0x20, 0x30, 0x40]);
    expect(timingSafeBytesEqual(base, Buffer.from([0x11, 0x20, 0x30, 0x40]))).toBe(false);
    expect(timingSafeBytesEqual(base, Buffer.from([0x10, 0x20, 0x31, 0x40]))).toBe(false);
    expect(timingSafeBytesEqual(base, Buffer.from([0x10, 0x20, 0x30, 0x41]))).toBe(false);
  });

  it('respects byteOffset and byteLength on subarray views', () => {
    const backing = Buffer.from([0, 1, 2, 3, 4, 1, 2, 3, 9]);
    const sliceA = backing.subarray(1, 4);
    const sliceB = backing.subarray(5, 8);
    const sliceC = backing.subarray(0, 3);

    expect(timingSafeBytesEqual(sliceA, sliceB)).toBe(true);
    expect(timingSafeBytesEqual(sliceA, sliceC)).toBe(false);
  });
});

describe('timingSafeTokenEqual', () => {
  it('returns true for matching tokens', () => {
    const value = 'sample-fixture-alpha-0001-0002-0003';
    expect(timingSafeTokenEqual(value, value)).toBe(true);
    expect(timingSafeTokenEqual(value, `${value}`)).toBe(true);
  });

  it('returns false for different-length tokens including prefix and suffix matches', () => {
    expect(timingSafeTokenEqual('secret-token', 'secret-token-extra')).toBe(false);
    expect(timingSafeTokenEqual('secret-token-extra', 'secret-token')).toBe(false);
    expect(timingSafeTokenEqual('a', 'aa')).toBe(false);
  });

  it('returns false for single-character differences', () => {
    expect(timingSafeTokenEqual('abcdef123456', 'bbcdef123456')).toBe(false);
    expect(timingSafeTokenEqual('abcdef123456', 'abcdeg123456')).toBe(false);
    expect(timingSafeTokenEqual('abcdef123456', 'abcdef123457')).toBe(false);
    expect(timingSafeTokenEqual('SecretToken', 'secrettoken')).toBe(false);
  });

  it('handles empty strings safely', () => {
    expect(timingSafeTokenEqual('', '')).toBe(true);
    expect(timingSafeTokenEqual('', 'x')).toBe(false);
    expect(timingSafeTokenEqual('x', '')).toBe(false);
  });

  it('handles multi-byte Unicode and emoji tokens accurately', () => {
    const unicodeToken = 'tok-αβγ-🔑-café';
    expect(timingSafeTokenEqual(unicodeToken, 'tok-αβγ-🔑-café')).toBe(true);
    expect(timingSafeTokenEqual(unicodeToken, 'tok-αβγ-🔑-cafè')).toBe(false);
    expect(timingSafeTokenEqual('café'.normalize('NFC'), 'café'.normalize('NFD'))).toBe(false);
  });
});
