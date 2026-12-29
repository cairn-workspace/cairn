import { describe, expect, test } from 'vitest';
import {
  BRIEF_BACKEND_IDS,
  BRIEF_CANDIDATES,
  BRIEF_MARKER_BEGIN,
  BRIEF_MARKER_END,
} from '../src/protocol/brief-file.js';

describe("the vocabulary's own shape constraints", () => {
  test('every backend has a candidate order', () => {
    for (const backend of BRIEF_BACKEND_IDS) {
      expect(BRIEF_CANDIDATES[backend].length).toBeGreaterThan(0);
    }
  });

  test('the marker string is an HTML comment (inert in the renderer) and never appears twice in the same string', () => {
    expect(BRIEF_MARKER_BEGIN.startsWith('<!--')).toBe(true);
    expect(BRIEF_MARKER_BEGIN.endsWith('-->')).toBe(true);
    expect(BRIEF_MARKER_END.startsWith('<!--')).toBe(true);
    expect(BRIEF_MARKER_END.endsWith('-->')).toBe(true);
    expect(BRIEF_MARKER_BEGIN).not.toBe(BRIEF_MARKER_END);
  });
});
