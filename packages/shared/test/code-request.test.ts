import { describe, expect, test } from 'vitest';
import { codeCardOf, REQUEST_CODE_TOOL } from '../src/protocol/code-request.js';

const validCard = {
  kind: REQUEST_CODE_TOOL,
  requestId: 'req-code-1',
  status: 'waiting' as const,
  projectId: 'proj_12345',
  projectName: 'cairn',
  description: 'Link the repository',
  askedFor: ['m1'],
};

describe('codeCardOf', () => {
  test('parses valid card objects and JSON strings', () => {
    expect(codeCardOf(validCard)).toEqual(validCard);
    expect(codeCardOf(JSON.stringify(validCard))).toEqual(validCard);
  });

  test('returns null quickly for non-cards, wrong kind, and malformed JSON', () => {
    expect(codeCardOf(null)).toBeNull();
    expect(codeCardOf(undefined)).toBeNull();
    expect(codeCardOf(42)).toBeNull();
    expect(codeCardOf('plain text')).toBeNull();
    expect(codeCardOf('{invalid')).toBeNull();
    expect(codeCardOf({ text: 'ordinary message' })).toBeNull();
    expect(codeCardOf({ ...validCard, kind: 'other_tool' })).toBeNull();
    expect(codeCardOf({ ...validCard, status: 'unknown' })).toBeNull();
  });
});
