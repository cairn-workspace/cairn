import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import {
  cancelQuotaWaitControl,
  OAR_QUOTA_CONTROL_KIND,
  OAR_QUOTA_CONTROL_PREFIX,
} from '../src/services/providers/quota-classifier.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('cancelQuotaWaitControl', () => {
  test('returns false for missing row, invalid JSON, wrong kind/state, and true when cancelling waiting control', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const thread = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id));

    expect(cancelQuotaWaitControl(s.db, 'missing-session', now)).toBe(false);

    const invalidId = `${OAR_QUOTA_CONTROL_PREFIX}invalid-json`;
    s.db
      .insert(chiefMessage)
      .values({
        id: invalidId,
        threadId: thread.id,
        role: 'system',
        content: '{not-json',
        createdAt: now,
      })
      .run();
    expect(cancelQuotaWaitControl(s.db, 'invalid-json', now)).toBe(false);

    const wrongKindId = `${OAR_QUOTA_CONTROL_PREFIX}wrong-kind`;
    s.db
      .insert(chiefMessage)
      .values({
        id: wrongKindId,
        threadId: thread.id,
        role: 'system',
        content: JSON.stringify({ kind: 'other', state: 'waiting' }),
        createdAt: now,
      })
      .run();
    expect(cancelQuotaWaitControl(s.db, 'wrong-kind', now)).toBe(false);

    const resumedId = `${OAR_QUOTA_CONTROL_PREFIX}already-resumed`;
    s.db
      .insert(chiefMessage)
      .values({
        id: resumedId,
        threadId: thread.id,
        role: 'system',
        content: JSON.stringify({ kind: OAR_QUOTA_CONTROL_KIND, state: 'resumed' }),
        createdAt: now,
      })
      .run();
    expect(cancelQuotaWaitControl(s.db, 'already-resumed', now)).toBe(false);

    const waitingId = `${OAR_QUOTA_CONTROL_PREFIX}waiting-1`;
    s.db
      .insert(chiefMessage)
      .values({
        id: waitingId,
        threadId: thread.id,
        role: 'system',
        content: JSON.stringify({ kind: OAR_QUOTA_CONTROL_KIND, state: 'waiting', quota: {} }),
        createdAt: now,
      })
      .run();
    expect(cancelQuotaWaitControl(s.db, 'waiting-1', now + 10)).toBe(true);
    const updated = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, waitingId)).get();
    expect(updated).toBeDefined();
    if (!updated || typeof updated.content !== 'string') throw new Error('expected string content');
    expect((JSON.parse(updated.content) as { state: string }).state).toBe('cancelled');
  });
});
