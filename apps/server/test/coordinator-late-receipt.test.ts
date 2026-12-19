import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { chiefThread, coordinatorInput, team } from '../src/db/schema.js';
import {
  consumeCoordinatorInput,
  releasePendingInitialInputs,
} from '../src/services/coordinator/coordinator-inputs.js';

const THREAD = 'chief-thread-late-receipt';
const STEP = 'step-late-receipt';

function world() {
  const db = openMemoryDb();
  const now = 1_700_000_000_000;
  db.insert(team).values({ id: 'team-a', name: 'A', createdAt: now }).run();
  db.insert(chiefThread)
    .values({
      id: THREAD,
      chiefId: 'chief-a',
      userId: 'user-a',
      teamId: 'team-a',
      title: 'Late receipt',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return db;
}

function queueInitial(db: ReturnType<typeof world>, id: string) {
  db.insert(coordinatorInput)
    .values({
      id,
      threadId: THREAD,
      stepId: STEP,
      kind: 'initial',
      ownerMessageIds: [id],
      content: '帮我查一下第一次失败的原因',
      conversationId: 'conv-1',
      state: 'pending',
      attempt: 1,
      entryId: null,
      successorStepId: null,
      createdAt: 1_700_000_000_000,
    })
    .run();
}

const rowOf = (db: ReturnType<typeof world>, id: string) =>
  db.select().from(coordinatorInput).where(eq(coordinatorInput.id, id)).get();

test('a receipt that arrives after the server released the input is absorbed', () => {
  const db = world();
  queueInitial(db, 'input-released');
  expect(releasePendingInitialInputs(db, STEP)).toBe(1);

  expect(() => consumeCoordinatorInput(db, 'input-released')).not.toThrow();

  const row = rowOf(db, 'input-released');
  expect(row?.state).toBe('released');
  expect(row?.entryId).toBeNull();
});

test('a late receipt never revives a released input or re-attributes its owner messages', () => {
  const db = world();
  queueInitial(db, 'input-released');
  releasePendingInitialInputs(db, STEP);

  consumeCoordinatorInput(db, 'input-released', 'conv-1', '7');

  expect(rowOf(db, 'input-released')?.state).toBe('released');
  expect(db.select().from(coordinatorInput).all()).toHaveLength(1);
});

test('a pending input still settles into its receipt', () => {
  const db = world();
  queueInitial(db, 'input-pending');

  consumeCoordinatorInput(db, 'input-pending', 'conv-1', '7');

  const row = rowOf(db, 'input-pending');
  expect(row?.state).toBe('consumed');
  expect(row?.entryId).toBe('7');
});

test('a consumed input still refuses a different receipt', () => {
  const db = world();
  queueInitial(db, 'input-consumed');
  consumeCoordinatorInput(db, 'input-consumed', 'conv-1', '7');

  expect(() => consumeCoordinatorInput(db, 'input-consumed', 'conv-1', '8')).toThrow(
    /different receipt/,
  );
});
