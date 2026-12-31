import { describe, expect, test } from 'vitest';
import {
  REQUEST_SECRET_TOOL,
  secretCardOf,
  secretRequestAnswerSchema,
  secretRequestDeclined,
  secretRequestParamsSchema,
  secretRequestSaved,
} from '../src/protocol/secret-request.js';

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
    const okCheck = { ...validCard, check: { ok: true as const, latencyMs: 12 } };
    expect(secretCardOf(okCheck)).toEqual(okCheck);
    const errCheck = { ...validCard, check: { ok: false as const, error: 'boom' } };
    expect(secretCardOf(errCheck)).toEqual(errCheck);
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

describe('secretRequestParamsSchema and secretRequestAnswerSchema', () => {
  test('enforces projectId presence strictly by scope', () => {
    expect(
      secretRequestParamsSchema.safeParse({
        name: 'OPENAI_API_KEY',
        scope: 'team',
        description: 'Team key',
      }).success,
    ).toBe(true);
    expect(
      secretRequestParamsSchema.safeParse({
        name: 'OPENAI_API_KEY',
        scope: 'team',
        projectId: 'proj-1',
        description: 'Team key',
      }).success,
    ).toBe(false);
    expect(
      secretRequestParamsSchema.safeParse({
        name: 'OPENAI_API_KEY',
        scope: 'project',
        projectId: 'proj-1',
        description: 'Project key',
      }).success,
    ).toBe(true);
    expect(
      secretRequestParamsSchema.safeParse({
        name: 'OPENAI_API_KEY',
        scope: 'project',
        description: 'Project key',
      }).success,
    ).toBe(false);
  });

  test('validates save/cancel answers, control characters, and status messages', () => {
    expect(
      secretRequestAnswerSchema.safeParse({
        decision: 'save',
        requestId: 'req-1',
        value: '  example-secret-value  ',
      }).success,
    ).toBe(true);
    expect(
      secretRequestAnswerSchema.safeParse({
        decision: 'save',
        requestId: 'req-1',
        value: 'bad\u0007value',
      }).success,
    ).toBe(false);
    expect(
      secretRequestAnswerSchema.safeParse({
        decision: 'cancel',
        requestId: 'req-1',
      }).success,
    ).toBe(true);
    expect(secretRequestSaved('OPENAI_API_KEY', 'team')).toContain('OPENAI_API_KEY');
    expect(secretRequestDeclined('OPENAI_API_KEY')).toContain('OPENAI_API_KEY');
  });
});
