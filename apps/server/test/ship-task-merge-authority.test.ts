import type { AskUserQuestionContent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board } from './task-merge-harness.js';

async function setupMergeAuth() {
  const t = await board();
  const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
  const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
  const insertMsg = (
    id: string,
    opts: {
      thread?: string;
      role?: 'user' | 'assistant' | 'system';
      origin?: 'user' | 'synthetic' | 'task-prompt' | null;
      sentByAgent?: boolean | null;
      text?: string;
    } = {},
  ) => {
    t.srv.db
      .insert(chiefMessage)
      .values({
        id,
        threadId: opts.thread ?? threadId,
        role: opts.role ?? 'user',
        content: opts.text ?? 'merge #1',
        origin: opts.origin === undefined ? 'user' : opts.origin,
        sentByAgent: opts.sentByAgent ?? null,
        createdAt: nowMs(),
      })
      .run();
  };
  const mergeCards = () =>
    t.srv.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((row) => {
        if (typeof row.content !== 'string') return false;
        try {
          const parsed = JSON.parse(row.content) as Partial<AskUserQuestionContent>;
          return parsed.kind === 'ask_user_question' && parsed.merge?.sessionId === 'sess_box';
        } catch {
          return false;
        }
      });
  const shipRow = () =>
    t.srv.db.select().from(session).where(eq(session.id, 'sess_box')).get()?.ship;
  return { t, threadId, insertMsg, mergeCards, shipRow };
}

describe('ship_task merge authority (#7418)', () => {
  test('shows the merge card instead of shipping when no ownerMessageId is provided', async () => {
    const { t, threadId, mergeCards, shipRow } = await setupMergeAuth();
    const shipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      sessionId: 'coord-sess-auth-1',
      askUserParkMs: 0,
      turnOwnerMessageIds: () => [],
    });
    const res = (await shipTool.invoke({ sessionId: 'sess_box' })) as Record<string, unknown>;
    expect(res.confirmationRequired).toBe(true);
    expect(shipRow()).toBeNull();
    expect(mergeCards()).toHaveLength(1);
  });

  test('shows the merge card when ownerMessageId belongs to another conversation or is not an owner message', async () => {
    const { t, threadId, insertMsg, mergeCards, shipRow } = await setupMergeAuth();
    insertMsg('msg-coord-assistant', { role: 'assistant', origin: null, text: 'I will merge' });
    insertMsg('msg-schedule-wake', { role: 'user', origin: 'synthetic', text: 'wake' });
    const shipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      sessionId: 'coord-sess-auth-2',
      askUserParkMs: 0,
      turnOwnerMessageIds: () => ['msg-coord-assistant', 'msg-schedule-wake', 'msg-other-thread'],
    });
    for (const badId of ['msg-other-thread', 'msg-coord-assistant', 'msg-schedule-wake']) {
      const res = (await shipTool.invoke({
        sessionId: 'sess_box',
        ownerMessageId: badId,
      })) as Record<string, unknown>;
      expect(res.confirmationRequired).toBe(true);
    }
    expect(shipRow()).toBeNull();
    expect(mergeCards().length).toBeGreaterThanOrEqual(1);
  });

  test('shows the merge card on a wake with no owner message and no recorded merge request', async () => {
    const { t, threadId, insertMsg, mergeCards, shipRow } = await setupMergeAuth();
    insertMsg('msg-old-owner', { text: 'fix the counter' });
    const shipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      sessionId: 'coord-sess-auth-3',
      askUserParkMs: 0,
      turnOwnerMessageIds: () => [],
    });
    const res = (await shipTool.invoke({
      sessionId: 'sess_box',
      ownerMessageId: 'msg-old-owner',
    })) as Record<string, unknown>;
    expect(res.confirmationRequired).toBe(true);
    expect(shipRow()).toBeNull();
    expect(mergeCards()).toHaveLength(1);
  });

  test('merges directly without a card when owner asks in the current turn and records ownerMessageId', async () => {
    const { t, threadId, insertMsg, mergeCards, shipRow } = await setupMergeAuth();
    insertMsg('msg-merge-now', { text: 'merge #1' });
    const shipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      sessionId: 'coord-sess-auth-4',
      askUserParkMs: 0,
      turnOwnerMessageIds: () => ['msg-merge-now'],
    });
    const res = (await shipTool.invoke({
      sessionId: 'sess_box',
      ownerMessageId: 'msg-merge-now',
    })) as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect(res.ownerMessageId).toBe('msg-merge-now');
    expect(shipRow()?.ownerMessageId).toBe('msg-merge-now');
    expect(mergeCards()).toHaveLength(0);
  });

  test('merges directly on a later wake when steer_task recorded the owner merge request', async () => {
    const { t, threadId, insertMsg, mergeCards, shipRow } = await setupMergeAuth();
    insertMsg('msg-merge-when-done', { text: 'merge when done' });
    const steerTool = testCoordinatorMcpTool(t.srv, 'steer_task', {
      threadId,
      sessionId: 'coord-sess-auth-5',
      turnOwnerMessageIds: () => ['msg-merge-when-done'],
    });
    await steerTool.invoke({
      sessionId: 'sess_box',
      text: 'Owner asked to merge when done',
      mergeRequestMessageId: 'msg-merge-when-done',
    });
    await t.finishTurn(2, 'done');
    const wakeShipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      sessionId: 'coord-sess-auth-5',
      askUserParkMs: 0,
      turnOwnerMessageIds: () => [],
    });
    const res = (await wakeShipTool.invoke({
      sessionId: 'sess_box',
      ownerMessageId: 'msg-merge-when-done',
    })) as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect(res.ownerMessageId).toBe('msg-merge-when-done');
    expect(shipRow()?.ownerMessageId).toBe('msg-merge-when-done');
    expect(mergeCards()).toHaveLength(0);
  });
  test('records mergeRequestMessageId on dispatch_task and rejects invalid message IDs', async () => {
    const { t, threadId, insertMsg } = await setupMergeAuth();
    insertMsg('msg-dispatch-merge', { text: 'fix footer and merge once done' });
    insertMsg('msg-dispatch-old', { text: 'earlier message' });
    const dispatchTool = testCoordinatorMcpTool(t.srv, 'dispatch_task', {
      threadId,
      projectId: 'proj_board',
      sessionId: 'coord-sess-auth-6',
      turnOwnerMessageIds: () => ['msg-dispatch-merge'],
    });
    await expect(
      dispatchTool.invoke({
        title: 'Bad merge ref',
        prompt: 'fix footer',
        projectId: 'proj_board',
        mergeRequestMessageId: 'msg-dispatch-old',
      }),
    ).rejects.toThrow(/owner message in the current turn/);

    const dispatched = (await dispatchTool.invoke({
      title: 'Fix footer',
      prompt: 'fix footer and merge once done',
      projectId: 'proj_board',
      mergeRequestMessageId: 'msg-dispatch-merge',
    })) as { workerSessionId: string; todoId: string };
    const meta = oarStreamStoreOf(t.srv.ctx).readSessionMetadata(dispatched.workerSessionId);
    expect(meta?.mergeRequestMessageId).toBe('msg-dispatch-merge');
    const linked = t.srv.db.select().from(todo).where(eq(todo.id, dispatched.todoId)).get();
    expect(linked?.request?.mergeRequestMessageId).toBe('msg-dispatch-merge');
  });
});
