import { transcriptPromptRowId } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { rewindChiefThread, upsertChiefMessage } from '../src/services/chief.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function syntheticMessage(
  content = `Synthetic wake text\n![event](attachment:${H.teamId}/event.png)`,
) {
  const id = transcriptPromptRowId('wake-turn');
  upsertChiefMessage(H.s.db, {
    id,
    threadId: H.threadId,
    role: 'user',
    content,
    createdAt: nowMs(),
  });
  return id;
}

describe('synthetic transcript rows never authorize owner words', () => {
  test('rewind refuses a synthetic anchor before recording it as an owner message', () => {
    const id = syntheticMessage();
    const before = H.s.db.select().from(chiefMessage).all();
    expect(() => rewindChiefThread(H.s.svc, H.teamId, H.threadId, { messageId: id })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(H.s.db.select().from(coordinatorInput).all()).toEqual([]);
    expect(H.s.db.select().from(chiefMessage).all()).toEqual(before);
  });
});
