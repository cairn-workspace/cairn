import { CHIEF_TURN_ERROR_KIND } from '@cairn/shared';
import { describe, expect, onTestFinished, test } from 'vitest';
import { chiefMessage, chiefThread } from '../src/db/schema.js';
import { turnErrorOf, turnErrorRecordOf } from '../src/services/chief/helpers.js';
import { ensureChief } from '../src/services/chief-store.js';
import { bootServer } from './helpers.js';

describe('chief helpers turnErrorRecordOf', () => {
  test('returns null when missing or malformed and parses stored JSON error records', () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const now = Date.now();
    const chiefRow = ensureChief(s.svc, s.team.id);
    const threadId = 'thread-chief-helpers';
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Helpers test',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-h',
        sessionOpenedAt: now,
      })
      .run();

    expect(turnErrorRecordOf(s.db, 'missing-step')).toBeNull();
    expect(turnErrorOf(s.db, 'missing-step')).toBeNull();

    s.db
      .insert(chiefMessage)
      .values({
        id: 'chief-err-valid-step',
        threadId,
        role: 'system',
        content: JSON.stringify({
          kind: CHIEF_TURN_ERROR_KIND,
          message: 'quota reached',
          providerId: 'prov-1',
          provider: 'claude-code',
          model: 'claude-sonnet-4-6',
        }),
        createdAt: now - 100,
      })
      .run();

    expect(turnErrorRecordOf(s.db, 'valid-step')).toEqual({
      createdAt: now - 100,
      error: {
        kind: CHIEF_TURN_ERROR_KIND,
        message: 'quota reached',
        providerId: 'prov-1',
        provider: 'claude-code',
        model: 'claude-sonnet-4-6',
      },
    });
    expect(turnErrorOf(s.db, 'valid-step')).toBe('quota reached');

    s.db
      .insert(chiefMessage)
      .values({
        id: 'chief-err-bad-json',
        threadId,
        role: 'system',
        content: '{not-valid-json',
        createdAt: now - 50,
      })
      .run();
    expect(turnErrorRecordOf(s.db, 'bad-json')).toBeNull();
  });
});
