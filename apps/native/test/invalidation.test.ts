import { describe, expect, it } from 'vitest';
import { invalidationFor } from '../src/core/invalidation.js';

describe('realtime invalidation', () => {
  it('maps a message to its conversation and the thread list', () => {
    expect(invalidationFor({ type: 'message', conversationId: 'c1' }).keys).toEqual([
      'messages:c1',
      'chiefThreads',
    ]);
  });

  it('refetches the bootstrap snapshot on reconcile and reconnect', () => {
    for (const type of ['reconcile', 'reconnect']) {
      expect(invalidationFor({ type })).toEqual({ keys: ['bootstrap'], reconcile: true });
    }
  });

  it('ignores events it does not know', () => {
    expect(invalidationFor({ type: 'hello' })).toEqual({ keys: [], reconcile: false });
  });
});
