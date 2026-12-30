import { and, asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client.js';
import { chiefMessage, chiefThread, coordinatorInput, team } from '../src/db/schema.js';
import {
  failedTurnsSinceLastRun,
  requeueMissedWorkerWakes,
  TURN_ERROR_ID_PREFIX,
} from '../src/services/coordinator/retry.js';
import { openMemoryDb } from './test-db.js';

function seedThread(db: Db): string {
  const now = 1_700_000_000_000;
  db.insert(team).values({ id: 't1', name: 'Team 1', createdAt: now }).run();
  db.insert(chiefThread)
    .values({
      id: 'th1',
      chiefId: 'chief-1',
      userId: 'u1',
      teamId: 't1',
      projectId: null,
      title: 'Main',
      createdAt: now,
      updatedAt: now,
      sessionId: 'sess-1',
      sessionOpenedAt: now,
    })
    .run();
  return 'th1';
}

function addInput(
  db: Db,
  threadId: string,
  row: {
    id: string;
    stepId: string;
    kind: 'initial' | 'steer';
    content: string;
    ownerMessageIds?: string[];
    createdAt: number;
  },
): void {
  db.insert(coordinatorInput)
    .values({
      id: row.id,
      threadId,
      stepId: row.stepId,
      kind: row.kind,
      ownerMessageIds: row.ownerMessageIds ?? [],
      content: row.content,
      state: 'consumed',
      entryId: `entry-${row.id}`,
      createdAt: row.createdAt,
    })
    .run();
}

function addErrorCard(db: Db, threadId: string, stepId: string, createdAt: number): void {
  db.insert(chiefMessage)
    .values({
      id: `${TURN_ERROR_ID_PREFIX}${stepId}`,
      threadId,
      role: 'system',
      content: JSON.stringify({ kind: 'chief_turn_error', message: 'provider 500' }),
      createdAt,
    })
    .run();
}

const pendingInputs = (db: Db, threadId: string) =>
  db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();

const hasErrorCard = (db: Db, threadId: string, stepId: string) =>
  db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}${stepId}`),
      ),
    )
    .get() !== undefined;

describe('requeueMissedWorkerWakes error-card preservation (#5784)', () => {
  it('requeues only the pure watch wake and keeps the error card when a failed watch turn took an owner steer', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      ownerMessageIds: ['msg-initial-1'],
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 'steer-1',
      stepId: 's1',
      kind: 'steer',
      ownerMessageIds: ['msg-steer-1'],
      content: 'USER_STEER_IMPORTANT_INSTRUCTION',
      createdAt: 1005,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: 'later user turn',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);
    expect(failedTurnsSinceLastRun(db, th, { endedStepId: 's2' })[0]?.ownerMessageIds).toEqual([
      'msg-initial-1',
      'msg-steer-1',
    ]);
    expect(requeueMissedWorkerWakes(db, th, 's2')).toBe(1);
    const pending = pendingInputs(db, th);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toContain('Worker finished task #1');
    expect(pending[0]?.content).not.toContain('USER_STEER_IMPORTANT_INSTRUCTION');
    expect(pending[0]?.ownerMessageIds).toEqual([]);
    expect(hasErrorCard(db, th, 's1')).toBe(true);
  });

  it('deletes the error card for a pure watch wake turn with no user steers or ownerMessageIds', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: 'later user turn',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);
    expect(requeueMissedWorkerWakes(db, th, 's2')).toBe(1);
    expect(hasErrorCard(db, th, 's1')).toBe(false);
  });

  it('keeps the error card when watch block is covered by endedStepId but turn carried a steer or ownerMessageIds', () => {
    const db = openMemoryDb();
    const th = seedThread(db);
    addInput(db, th, {
      id: 's1',
      stepId: 's1',
      kind: 'initial',
      ownerMessageIds: ['msg-owner-1'],
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    addInput(db, th, {
      id: 'steer-1',
      stepId: 's1',
      kind: 'steer',
      content: 'USER_STEER_STILL_NEEDED',
      createdAt: 1005,
    });
    addInput(db, th, {
      id: 's2',
      stepId: 's2',
      kind: 'initial',
      content: '[wake:settle] provenance=watch:td1\nNewer watch wake for td1',
      createdAt: 2000,
    });
    addErrorCard(db, th, 's1', 1010);
    expect(requeueMissedWorkerWakes(db, th, 's2')).toBe(0);
    expect(pendingInputs(db, th)).toHaveLength(0);
    expect(hasErrorCard(db, th, 's1')).toBe(true);
  });
});
