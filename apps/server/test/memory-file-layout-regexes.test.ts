import { describe, expect, it } from 'vitest';
import { extractMemorySubjectKey } from '../src/services/memory/memory-conflict.js';
import {
  STALE_MEMORY_MARKER_RE,
  STRIKETHROUGH_BULLET_RE,
  TRAILING_PUNCT_RE,
} from '../src/services/memory/memory-file-layout.js';

describe('unified memory regexes (#6361)', () => {
  it('treats strikethrough bullets with trailing annotations identically as superseded', () => {
    const annotated = '- ~~old rule: foo~~ [superseded] (invalidated 2026-12-23, replaced by: bar)';
    const plain = '- ~~old rule: foo~~';
    expect(STRIKETHROUGH_BULLET_RE.test(plain)).toBe(true);
    expect(STRIKETHROUGH_BULLET_RE.test(annotated)).toBe(true);
    expect(STALE_MEMORY_MARKER_RE.test(annotated)).toBe(true);
    expect(extractMemorySubjectKey(annotated)).toBeNull();
    expect(extractMemorySubjectKey(plain)).toBeNull();
    expect('hello。；.'.replace(TRAILING_PUNCT_RE, '')).toBe('hello');
  });
});
