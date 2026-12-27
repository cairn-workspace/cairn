import { describe, expect, test } from 'vitest';
import { REQUEST_SECRET_TOOL, secretCardOf } from '../src/protocol/secret-request.js';

const validCard = {
  kind: REQUEST_SECRET_TOOL,
  requestId: 'req-secret-1',
  status: 'waiting' as const,
  name: 'OPENAI_API_KEY',
  label: 'OpenAI API Key',
  projectId: null,
  description: 'Paste your key',
  askedFor: ['m1'],
};

describe('secretCardOf', () => {
  test('parses valid card objects and JSON strings', () => {
    expect(secretCardOf(validCard)).toEqual(validCard);
    expect(secretCardOf(JSON.stringify(validCard))).toEqual(validCard);
  });

  test('returns null quickly for non-cards, wrong kind, and malformed JSON', () => {
    expect(secretCardOf(null)).toBeNull();
    expect(secretCardOf(undefined)).toBeNull();
    expect(secretCardOf(123)).toBeNull();
    expect(secretCardOf('plain text')).toBeNull();
    expect(secretCardOf('{invalid')).toBeNull();
    expect(secretCardOf({ text: 'ordinary message' })).toBeNull();
    expect(secretCardOf({ ...validCard, kind: 'other_tool' })).toBeNull();
    expect(secretCardOf({ ...validCard, status: 'bad' })).toBeNull();
  });
});
