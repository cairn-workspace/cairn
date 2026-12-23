import { REQUEST_SECRET_TOOL, type SecretCardContent } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';

const NOW = 1_758_000_000_000;

const row = (over: Partial<SecretCardContent> = {}): MessageRow =>
  ({
    id: 'secret-1',
    role: 'assistant',
    content: JSON.stringify({
      kind: REQUEST_SECRET_TOOL,
      requestId: 'secret-1',
      status: 'waiting',
      name: 'ACME_API_KEY',
      label: 'ACME_API_KEY',
      projectId: null,
      description: 'The Acme API key.',
      askedFor: [],
      ...over,
    }),
    createdAt: NOW,
  }) as MessageRow;

describe('request_secret in the Coordinator conversation', () => {
  test('a stored request is a card naming the secret, its scope and purpose', () => {
    expect(mapChiefStream([row()])).toEqual([
      {
        kind: 'secret-request',
        id: 'secret-1',
        name: 'ACME_API_KEY',
        scope: 'team',
        projectId: null,
        description: 'The Acme API key.',
        outcome: 'waiting',
      },
    ]);
    expect(mapChiefStream([row({ projectId: 'p1' })])[0]).toMatchObject({
      scope: 'project',
      projectId: 'p1',
    });
  });

  test('the card shows how the request ended', () => {
    for (const status of ['saved', 'declined'] as const)
      expect(mapChiefStream([row({ status })])[0]).toMatchObject({ outcome: status });
  });

  test('the call that posted the card adds nothing beside it', () => {
    const call = {
      id: 'm1',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: { id: 'c1', name: REQUEST_SECRET_TOOL, arguments: {}, startedAt: NOW, endedAt: NOW },
      },
      createdAt: NOW,
    } as MessageRow;
    expect(mapChiefStream([call, row()]).map((item) => item.kind)).toEqual(['secret-request']);
  });
});
