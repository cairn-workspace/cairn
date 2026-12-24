import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefThread, coordinatorInput } from '../src/db/schema.js';
import {
  consumeCoordinatorInput,
  pullCoordinatorInput,
  queueCoordinatorInput,
  releaseCoordinatorInput,
} from '../src/services/coordinator/coordinator-inputs.js';
import {
  chiefPendingMessages,
  withdrawChiefMessage,
} from '../src/services/coordinator/coordinator-turns.js';
import { sendChiefMessage } from '../src/services/coordinator/service.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();
const row = (id: string) =>
  H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, id)).get();
function heldBatch() {
  const send = (content: string) =>
    sendChiefMessage({ db: H.s.db, user: H.s.user, hub: H.s.hub }, H.teamId, {
      threadId: H.threadId,
      content,
    }).message.id;
  const parentId = send('Start.');
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', entryId: '0' })
    .where(eq(coordinatorInput.id, parentId))
    .run();
  H.s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId: parentId, claimedAt: Date.now() } })
    .where(eq(chiefThread.id, H.threadId))
    .run();
  const id = send('Keep my image.');
  H.s.db.delete(coordinatorInput).where(eq(coordinatorInput.id, id)).run();
  queueCoordinatorInput(
    H.s.db,
    { id: parentId, buildId: H.threadId },
    { id, buildId: H.threadId, ownerMessageIds: [id] },
    'Keep my image.',
  );
  return { parentId, id };
}

test('a released successor displays and withdraws under its authentic owner identity', async () => {
  const b = heldBatch();
  releaseCoordinatorInput(H.s.db, b.id, null);
  expect(row(b.id)?.state).toBe('released');
  expect(chiefPendingMessages(H.s.db, H.threadId)).toContainEqual({
    messageId: b.id,
    state: 'queued',
  });
  await expect(withdrawChiefMessage({ db: H.s.db }, H.teamId, H.threadId, b.id)).resolves.toEqual({
    ok: true,
  });
  expect(H.s.db.select().from(coordinatorInput).all()).toHaveLength(3);
});

test('a receipt retires its pending execution', () => {
  const b = heldBatch();
  expect(pullCoordinatorInput(H.s.db, b.parentId, '2')?.id).toBe(b.id);
  consumeCoordinatorInput(H.s.db, b.id, '2', '4');
  expect(row(b.id)?.state).toBe('consumed');
  expect(H.s.db.select().from(coordinatorInput).all()).toHaveLength(2);
});
