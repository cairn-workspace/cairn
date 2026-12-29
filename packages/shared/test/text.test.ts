import { describe, expect, test } from 'vitest';
import { stripTrailingSlashes as stripFromIndex } from '../src/index.js';
import { stripTrailingSlashes } from '../src/tools/text.js';

describe('stripTrailingSlashes', () => {
  test('returns empty string for empty input', () => {
    expect(stripTrailingSlashes('')).toBe('');
  });

  test('strips root slash and slash-only strings to empty string', () => {
    expect(stripTrailingSlashes('/')).toBe('');
    expect(stripTrailingSlashes('///')).toBe('');
  });

  test('strips single and multiple trailing slashes from URLs and paths', () => {
    expect(stripTrailingSlashes('https://example.com/')).toBe('https://example.com');
    expect(stripTrailingSlashes('https://example.com///')).toBe('https://example.com');
    expect(stripTrailingSlashes('https://example.com/api/v1/')).toBe('https://example.com/api/v1');
    expect(stripTrailingSlashes('https://example.com/api/v1///')).toBe(
      'https://example.com/api/v1',
    );
    expect(stripTrailingSlashes('/a/b/c//')).toBe('/a/b/c');
  });

  test('preserves strings without trailing slashes and internal slashes', () => {
    expect(stripTrailingSlashes('https://example.com/api/v1')).toBe('https://example.com/api/v1');
    expect(stripTrailingSlashes('https://example.com//foo//bar//')).toBe(
      'https://example.com//foo//bar',
    );
    expect(stripTrailingSlashes('path\\')).toBe('path\\');
  });

  test('is re-exported from the @cairn/shared root barrel', () => {
    expect(typeof stripFromIndex).toBe('function');
    expect(stripFromIndex).toBe(stripTrailingSlashes);
  });
});
