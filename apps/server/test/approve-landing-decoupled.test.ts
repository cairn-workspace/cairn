import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AskUserQuestionContent, TASK_SHIP_STATES, taskShipSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { startConfirmedMerge } from '../src/services/tasks/merge-confirm.js';
import {
  advanceMergeQueues,
  buildDefaultShipPrompt,
  startOarSessionShip,
} from '../src/services/tasks/task-ship.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board, CLEAN_A, HEAD } from './task-merge-harness.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MERGE_QUEUE_FILE = resolve(TEST_DIR, '../src/services/tasks/merge-queue.ts');

describe('decoupled landing authorization and retired Cairn merge-queue (#8100)', () => {
  test('retires Cairn competing merge-queue.ts module', () => {
    expect(existsSync(MERGE_QUEUE_FILE)).toBe(false);
  });

  test('buildDefaultShipPrompt delegates GitHub landing to repo-owned mechanisms with zero hardcoded direct push to base', () => {
    const prompt = buildDefaultShipPrompt({
      repoKind: 'github',
      taskBranch: 'cairn/task-1',
      baseBranch: 'main',
    });
    expect(prompt).not.toMatch(/git push\s+--no-force\s+origin\s+HEAD:refs\/heads\/main/);
    expect(prompt).toMatch(/land\.mjs|landing script|repository/i);
    expect(prompt).toMatch(/gh pr merge|pull request|merge queue/i);
    expect(prompt).toMatch(/never force-push/i);
  });

  test('two tasks in the same project authorize and start shipping concurrently without waiting in a Cairn merge queue', async () => {
    const t = await board();
    await t.seedTask('note', 2);

    const from = t.sent.length;
    const first = await t.pressMerge('box');
    expect(first.status).toBe(202);
    expect(t.task('box').ship).toMatchObject({ state: 'shipping', target: 'main' });

    const second = await t.pressMerge('note');
    expect(second.status).toBe(202);
    expect(t.task('note').ship).toMatchObject({ state: 'shipping', target: 'main' });

    await t.answerTestMerge(CLEAN_A, from, 'box');
    await t.answerTestMerge(CLEAN_A, from, 'note');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('startConfirmedMerge rejects stale headSha with 409 head-moved and issues a fresh confirmation card', async () => {
    const t = await board();
    const staleSha = '0'.repeat(40);

    expect(() =>
      startOarSessionShip(oarWorkerDispatchOf(t.srv.ctx), 'sess_box', { headSha: staleSha }),
    ).toThrow(/newer commits/i);

    const moved = startConfirmedMerge(oarWorkerDispatchOf(t.srv.ctx), {
      merge: { sessionId: 'sess_box', headSha: staleSha, option: 'Merge' },
      question: 'Ship box?',
      locale: 'en',
      threadId: 'thread-1',
    });
    expect(moved.kind).toBe('moved');
    if (moved.kind === 'moved') {
      expect(moved.error.status).toBe(409);
      expect(moved.error.reason).toBe('head-moved');
      expect(moved.card.merge.headSha).not.toBe(staleSha);
    }
  });

  test('advanceMergeQueues idempotently settles dead shipping rows on restart recovery', async () => {
    const t = await board();
    await t.seedTask('note', 2);

    t.srv.db
      .update(session)
      .set({ status: 'interrupted', ship: { state: 'shipping', target: 'main', at: nowMs() } })
      .where(eq(session.id, 'sess_note'))
      .run();
    t.srv.db.update(todo).set({ phase: 'stopped' }).where(eq(todo.id, 'todo_note')).run();

    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.sessionRow('note')?.ship?.state).toBe('failed');
  });

  test('retires queued ship state and ahead queue count from TASK_SHIP_STATES and taskShipSchema', () => {
    expect(TASK_SHIP_STATES).toEqual(['shipping', 'shipped', 'failed']);
    expect(taskShipSchema.safeParse({ state: 'queued', target: 'main', at: 1 }).success).toBe(
      false,
    );
    const parsed = taskShipSchema.parse({ state: 'shipping', target: 'main', at: 1, ahead: 2 });
    expect('ahead' in parsed).toBe(false);
  });

  test('startOarSessionShip persists authorized headSha and ownerMessageId on session.ship', async () => {
    const t = await board();
    const { shipId } = startOarSessionShip(oarWorkerDispatchOf(t.srv.ctx), 'sess_box', {
      headSha: HEAD,
      ownerMessageId: 'msg-owner-1',
    });
    expect(shipId).toMatch(/^ship_/);
    expect(t.sessionRow('box')?.ship).toMatchObject({
      state: 'shipping',
      target: 'main',
      headSha: HEAD,
      ownerMessageId: 'msg-owner-1',
    });
  });

  test('POST /api/oar/sessions/:id/ship enforces optional headSha binding with 409 head-moved', async () => {
    const t = await board();
    const staleRes = await t.srv.app.request('/api/oar/sessions/sess_box/ship', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ headSha: '0'.repeat(40) }),
    });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toMatchObject({ reason: 'head-moved' });
    expect(t.sessionRow('box')?.ship).toBeNull();

    const okRes = await t.srv.app.request('/api/oar/sessions/sess_box/ship', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ headSha: HEAD }),
    });
    expect(okRes.status).toBe(202);
    expect(t.sessionRow('box')?.ship).toMatchObject({ state: 'shipping', headSha: HEAD });
  });

  test('ship_task accepts todoId and headSha, retiring stale merge cards and issuing a fresh card on head-moved', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    t.srv.db
      .insert(chiefMessage)
      .values({
        id: 'msg-approve-1',
        threadId,
        role: 'user',
        content: 'approve landing for box now',
        origin: 'user',
        sentByAgent: null,
        createdAt: nowMs(),
      })
      .run();
    const shipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      projectId: 'proj_board',
      sessionId: 'coord-sess-8100',
      askUserParkMs: 0,
      turnOwnerMessageIds: () => ['msg-approve-1'],
    });
    const staleSha = '0'.repeat(40);
    const moved = (await shipTool.invoke({
      todoId: 'todo_box',
      headSha: staleSha,
      ownerQuote: 'approve landing for box now',
    })) as Record<string, unknown>;
    expect(moved).toMatchObject({
      confirmationRequired: true,
      headMoved: true,
      conflictReason: 'head-moved',
    });
    expect(t.sessionRow('box')?.ship).toBeNull();

    const parseAskCard = (content: unknown): Partial<AskUserQuestionContent> | null => {
      if (typeof content !== 'string') {
        return content !== null && typeof content === 'object'
          ? (content as Partial<AskUserQuestionContent>)
          : null;
      }
      try {
        return JSON.parse(content) as Partial<AskUserQuestionContent>;
      } catch {
        return null;
      }
    };

    const cardsBefore = t.srv.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .map((r) => parseAskCard(r.content))
      .filter((c): c is Partial<AskUserQuestionContent> => c?.kind === 'ask_user_question');
    expect(cardsBefore.some((c) => c.status === 'pending' && c.merge?.headSha === HEAD)).toBe(true);

    const movedAgain = (await shipTool.invoke({
      todoId: 'todo_box',
      headSha: staleSha,
      ownerQuote: 'approve landing for box now',
    })) as Record<string, unknown>;
    expect(movedAgain).toMatchObject({ confirmationRequired: true, headMoved: true });
    const cardsAfter = t.srv.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .map((r) => parseAskCard(r.content))
      .filter((c): c is Partial<AskUserQuestionContent> => c?.kind === 'ask_user_question');
    expect(
      cardsAfter.filter((c) => c.status === 'cancelled' && c.cancelKind === 'replaced'),
    ).toHaveLength(1);
    expect(
      cardsAfter.filter((c) => c.status === 'pending' && c.merge?.headSha === HEAD),
    ).toHaveLength(1);

    const started = (await shipTool.invoke({
      todoId: 'todo_box',
      headSha: HEAD,
      ownerQuote: 'approve landing for box now',
    })) as Record<string, unknown>;
    expect(started).toMatchObject({ ok: true, sessionId: 'sess_box' });
    expect(t.sessionRow('box')?.ship).toMatchObject({
      state: 'shipping',
      headSha: HEAD,
      ownerMessageId: 'msg-approve-1',
    });
  });

  test('ship_task MCP inputSchema exposes optional todoId and headSha without requiring sessionId', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    const shipTool = testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      projectId: 'proj_board',
      sessionId: 'coord-sess-8100-schema',
    });
    const schema = shipTool.inputSchema as {
      properties?: Record<string, { type?: string }>;
      required?: string[];
      additionalProperties?: boolean;
    };
    expect(schema.properties?.sessionId?.type).toBe('string');
    expect(schema.properties?.todoId?.type).toBe('string');
    expect(schema.properties?.headSha?.type).toBe('string');
    expect(schema.properties?.ownerQuote?.type).toBe('string');
    expect(schema.required ?? []).not.toContain('sessionId');
    expect(schema.additionalProperties).toBe(false);
  });
});
