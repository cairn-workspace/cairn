import { NOTHING_TO_STOP } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { stopChiefTurn, sweepOverlongChiefTurns } from '../src/services/chief-turns.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function deps(isCoordinatorThreadActive?: (threadId: string) => boolean) {
  return {
    db: H.s.db,
    hub: H.s.hub,
    convHub: H.s.convHub,
    machineHub: H.s.machineHub,
    user: H.s.user,
    isCoordinatorThreadActive,
  };
}

function setActiveRun(activeRun: { phase: string; stepId?: string } | null) {
  H.s.db
    .update(chiefThread)
    .set({ activeRun, updatedAt: nowMs() })
    .where(eq(chiefThread.id, H.threadId))
    .run();
}

function currentActiveRun() {
  return (
    H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()?.activeRun ?? null
  );
}

function insertCoordinatorInput(opts: {
  state: 'pending' | 'consumed' | 'released';
  ownerMessageIds?: string[];
  kind?: 'initial' | 'steer';
}) {
  const id = newUuidv7();
  const stepId = newUuidv7();
  H.s.db
    .insert(coordinatorInput)
    .values({
      id,
      threadId: H.threadId,
      stepId,
      kind: opts.kind ?? 'initial',
      ownerMessageIds: opts.ownerMessageIds ?? [],
      content: 'hello',
      conversationId: H.threadId,
      state: opts.state,
      entryId: opts.state === 'consumed' ? newUuidv7() : null,
      createdAt: nowMs(),
    })
    .run();
  return { id, stepId };
}

function insertUserMessage(id: string) {
  H.s.db
    .insert(chiefMessage)
    .values({
      id,
      threadId: H.threadId,
      role: 'user',
      content: 'hello',
      createdAt: nowMs(),
    })
    .run();
}

describe('stopChiefTurn & sweepOverlongChiefTurns orphaned activeRun recovery', () => {
  test('throws 409 NOTHING_TO_STOP when activeRun is null and no live steps exist', () => {
    setActiveRun(null);
    let err: unknown;
    try {
      stopChiefTurn(
        deps(() => false),
        H.teamId,
        H.threadId,
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect((err as HttpError).reason).toBe(NOTHING_TO_STOP);
  });

  test('stopChiefTurn settles orphaned activeRun when no claimed or queued steps exist', () => {
    setActiveRun({ phase: 'thinking', stepId: 'run-orphan-1' });
    const res = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
    );
    expect(res).toEqual({ delegated: false });
    expect(currentActiveRun()).toBeNull();
  });

  test('stopChiefTurn with messageId handles queued-only and empty orphaned activeRun states', () => {
    const msgId = newUuidv7();
    insertUserMessage(msgId);
    insertCoordinatorInput({ state: 'pending', ownerMessageIds: [msgId] });
    setActiveRun({ phase: 'thinking', stepId: 'run-queued-1' });

    const res1 = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      'nonexistent-msg',
    );
    expect(res1).toEqual({ delegated: false });
    expect(currentActiveRun()).toEqual({ phase: 'thinking', stepId: 'run-queued-1' });

    const res2 = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      msgId,
    );
    expect(res2).toEqual({ delegated: false });

    setActiveRun({ phase: 'thinking', stepId: 'run-orphan-2' });
    const res3 = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      'nonexistent-msg',
    );
    expect(res3).toEqual({ delegated: false });
    expect(currentActiveRun()).toBeNull();
  });

  test('stopChiefTurn on claimed turn settles activeRun when supervisor is inactive, keeps pending when active', () => {
    const msgId1 = newUuidv7();
    const msgId2 = newUuidv7();
    insertUserMessage(msgId1);
    insertUserMessage(msgId2);
    const claimed1 = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [msgId1] });
    const pending = insertCoordinatorInput({ state: 'pending', ownerMessageIds: [msgId2] });
    setActiveRun({ phase: 'thinking', stepId: claimed1.stepId });

    const resActive = stopChiefTurn(
      deps(() => true),
      H.teamId,
      H.threadId,
    );
    expect(resActive).toEqual({ delegated: false });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('pending');
    expect(currentActiveRun()).toEqual({ phase: 'thinking', stepId: claimed1.stepId });

    const claimed2 = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [msgId1] });
    setActiveRun({ phase: 'thinking', stepId: claimed2.stepId });
    const resInactiveMsg = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
      msgId1,
    );
    expect(resInactiveMsg).toEqual({ delegated: false });
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('pending');
    expect(currentActiveRun()).toEqual({ phase: 'chief' });

    const claimed3 = insertCoordinatorInput({ state: 'consumed', ownerMessageIds: [msgId1] });
    setActiveRun({ phase: 'thinking', stepId: claimed3.stepId });
    const resInactiveAll = stopChiefTurn(
      deps(() => false),
      H.teamId,
      H.threadId,
    );
    expect(resInactiveAll).toEqual({ delegated: false });
    expect(currentActiveRun()).toBeNull();
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, pending.id)).get()
        ?.state,
    ).toBe('released');
  });

  test('sweepOverlongChiefTurns settles orphaned activeRun when no pending input exists, keeps when pending exists', () => {
    setActiveRun({ phase: 'thinking', stepId: 'run-sweep-orphan' });
    sweepOverlongChiefTurns(
      deps(() => false),
      nowMs(),
    );
    expect(currentActiveRun()).toBeNull();

    setActiveRun({ phase: 'thinking', stepId: 'run-sweep-pending' });
    insertCoordinatorInput({ state: 'pending' });
    sweepOverlongChiefTurns(
      deps(() => false),
      nowMs(),
    );
    expect(currentActiveRun()).toEqual({ phase: 'thinking', stepId: 'run-sweep-pending' });
  });
});
