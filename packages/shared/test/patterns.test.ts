import { describe, expect, it } from 'vitest';
import {
  API_ERROR_PREFIX_RE,
  ENV_VAR_NAME_RE,
  GIT_SHA40_RE,
  MARKDOWN_FENCE_RE,
  UUID_RE,
} from '../src/index.js';

describe('shared canonical patterns (#6361)', () => {
  it('validates git sha40, env var names, markdown fences, API error prefix, and UUIDs', () => {
    expect(GIT_SHA40_RE.test('a'.repeat(40))).toBe(true);
    expect(GIT_SHA40_RE.test('a'.repeat(39))).toBe(false);
    expect(GIT_SHA40_RE.test('z'.repeat(40))).toBe(false);

    expect(ENV_VAR_NAME_RE.test('CAIRN_API_KEY')).toBe(true);
    expect(ENV_VAR_NAME_RE.test('1BAD')).toBe(false);

    expect(MARKDOWN_FENCE_RE.test('```ts')).toBe(true);
    expect(MARKDOWN_FENCE_RE.test('~~~')).toBe(true);
    expect(MARKDOWN_FENCE_RE.test('plain text')).toBe(false);

    expect(API_ERROR_PREFIX_RE.test('API Error: boom')).toBe(true);
    expect(API_ERROR_PREFIX_RE.test('Other error')).toBe(false);

    expect(UUID_RE.test('12345678-1234-1234-1234-123456789abc')).toBe(true);
    expect(UUID_RE.test('not-a-uuid')).toBe(false);
  });
});
