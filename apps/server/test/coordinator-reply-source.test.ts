import { describe, expect, test } from 'vitest';
import {
  isUnseenWakeTurn,
  turnKindForStep,
} from '../src/services/coordinator/coordinator-reply-source.js';
import type { StepRow } from '../src/services/machines/machine-deps.js';
import { bootServer } from './helpers.js';

function fakeStep(overrides: Partial<StepRow> = {}): StepRow {
  return {
    id: 'step-1',
    teamId: 'team-1',
    projectId: null,
    todoId: null,
    conversationId: 'chief:team-1',
    threadId: 'chief:team-1',
    kind: 'chief',
    status: 'pending',
    prompt: 'hello',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as StepRow;
}

describe('coordinator-reply-source', () => {
  test('turnKindForStep classifies owner and trigger prompts', () => {
    expect(turnKindForStep(fakeStep({ prompt: 'normal owner message' }))).toBe('user');
    expect(turnKindForStep(fakeStep({ prompt: '[wake] task finished' }))).toBe('user');
  });

  test('isUnseenWakeTurn returns false for plain owner messages', async () => {
    const srv = await bootServer();
    expect(isUnseenWakeTurn(srv.db, fakeStep({ prompt: 'plain owner prompt' }))).toBe(false);
  });
});
