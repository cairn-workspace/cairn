import { isValidProviderBaseUrl } from '@cairn/shared';
import { describe, expect, test } from 'vitest';

describe('isValidProviderBaseUrl', () => {
  test('accepts http and https URLs with non-empty hostnames', () => {
    expect(isValidProviderBaseUrl('https://api.example.com/v1')).toBe(true);
    expect(isValidProviderBaseUrl('http://127.0.0.1:8787/v1')).toBe(true);
    expect(isValidProviderBaseUrl('  https://relay.internal:8443/openai  ')).toBe(true);
  });

  test('rejects blank strings, non-http protocols, malformed URLs, and placeholders', () => {
    for (const invalid of [
      '',
      '   ',
      'not-a-url',
      'ftp://example.com/v1',
      'javascript:alert(1)',
      'https://{account}.example.com/v1',
      'http://',
    ]) {
      expect(isValidProviderBaseUrl(invalid), invalid).toBe(false);
    }
  });
});
