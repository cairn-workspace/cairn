import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Text } from '../src/node/sha256-text.js';

describe('sha256Text', () => {
  it('hashes empty string and ASCII text to lowercase UTF-8 SHA-256 hex', () => {
    expect(sha256Text('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Text('hello')).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
  });

  it('hashes multibyte UTF-8 text deterministically', () => {
    const sample = 'cairn-中文-🔥';
    const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
    expect(sha256Text(sample)).toBe(expected);
    expect(sha256Text(sample)).toHaveLength(64);
  });
});
