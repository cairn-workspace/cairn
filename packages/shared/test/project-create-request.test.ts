import { describe, expect, test } from 'vitest';
import {
  CREATE_PROJECT_TOOL,
  projectCreateCardOf,
} from '../src/protocol/project-create-request.js';

const validCard = {
  kind: CREATE_PROJECT_TOOL,
  requestId: 'req-proj-1',
  status: 'waiting' as const,
  proposedName: 'cairn',
  description: 'New workspace project',
  askedFor: ['m1'],
};

describe('projectCreateCardOf', () => {
  test('parses valid card objects and JSON strings', () => {
    expect(projectCreateCardOf(validCard)).toEqual(validCard);
    expect(projectCreateCardOf(JSON.stringify(validCard))).toEqual(validCard);
  });

  test('returns null quickly for non-cards, wrong kind, and malformed JSON', () => {
    expect(projectCreateCardOf(null)).toBeNull();
    expect(projectCreateCardOf(undefined)).toBeNull();
    expect(projectCreateCardOf(false)).toBeNull();
    expect(projectCreateCardOf('plain text')).toBeNull();
    expect(projectCreateCardOf('{invalid')).toBeNull();
    expect(projectCreateCardOf({ text: 'ordinary message' })).toBeNull();
    expect(projectCreateCardOf({ ...validCard, kind: 'other_tool' })).toBeNull();
    expect(projectCreateCardOf({ ...validCard, status: 'invalid' })).toBeNull();
  });
});
