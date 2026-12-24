import { CONTEXT_RESET_ROW_KIND } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { isContextResetContent } from '../src/services/conversations/context-reset.js';

describe('context-reset service', () => {
  test('recognizes valid context reset payloads and rejects non-matching or malformed values', () => {
    expect(isContextResetContent(JSON.stringify({ kind: CONTEXT_RESET_ROW_KIND }))).toBe(true);
    expect(isContextResetContent(`  {"kind":"${CONTEXT_RESET_ROW_KIND}"}  `)).toBe(true);
    expect(isContextResetContent({ kind: CONTEXT_RESET_ROW_KIND })).toBe(true);

    expect(isContextResetContent('plain text without brace')).toBe(false);
    expect(isContextResetContent('{not valid json')).toBe(false);
    expect(isContextResetContent(null)).toBe(false);
    expect(isContextResetContent(42)).toBe(false);
    expect(isContextResetContent([])).toBe(false);
    expect(isContextResetContent({ kind: 'something_else' })).toBe(false);
  });
});
