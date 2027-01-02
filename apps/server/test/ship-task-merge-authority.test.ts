import type { AskUserQuestionContent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { renderWakeState, wakeStateToken } from '../src/runtime/coordinator/wake-state.js';
import { seedRoute } from './helpers.js';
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

const card = { confirmationRequired: true };

describe('ship_task merge authority (#7418)', () => {
  async function ctx() {
    const m = await setupMergeAuth();
    const tool = (name: string, turnIds: readonly string[]) =>
      testCoordinatorMcpTool(m.t.srv, name, {
        threadId: m.threadId,
        projectId: 'proj_board',
        sessionId: 'coord-sess-auth',
        askUserParkMs: 0,
        turnOwnerMessageIds: () => turnIds,
      });
    const recorded = () =>
      m.t.srv.db.select().from(todo).where(eq(todo.id, 'todo_box')).get()?.mergeRequestMessageId;
    return { ...m, tool, recorded };
  }

  test('no owner words: a wake, or a turn about something else, gets the merge card', async () => {
    const { insertMsg, mergeCards, shipRow, tool } = await ctx();
    insertMsg('msg-other', { text: 'how is it going?' });
    for (const turn of [[], ['msg-other']]) {
      expect(await tool('ship_task', turn).invoke({ sessionId: 'sess_box' })).toMatchObject(card);
    }
    expect(shipRow()).toBeNull();
    expect(mergeCards().length).toBeGreaterThanOrEqual(1);
  });

  test('a quote the owner did not say in this turn merges nothing', async () => {
    const { t, threadId, insertMsg, shipRow, tool } = await ctx();
    insertMsg('msg-earlier', { text: 'merge the box task' });
    insertMsg('msg-now', { text: 'thanks' });
    insertMsg('msg-assistant', { role: 'assistant', origin: null, text: 'merge the box task' });
    insertMsg('msg-synthetic', { origin: 'synthetic', text: 'merge the box task' });
    insertMsg('msg-agent', { sentByAgent: true, text: 'merge the box task' });
    insertMsg('msg-quoting', {
      text: '<!-- reply source=msg-assistant -->\n> merge the box task\n\nwhat does this mean?',
    });
    t.srv.db
      .insert(chiefThread)
      .values({
        ...coordinatorThreadRow(
          { db: t.srv.db, hub: t.srv.hub, user: t.srv.user },
          ensureChief({ db: t.srv.db, hub: t.srv.hub, user: t.srv.user }, t.srv.team.id),
        ),
        id: 'chief-other-thread',
        projectId: 'proj_board',
      })
      .run();
    insertMsg('msg-elsewhere', { thread: 'chief-other-thread', text: 'merge the box task' });
    expect(threadId).not.toBe('chief-other-thread');
    const turn = [
      'msg-now',
      'msg-assistant',
      'msg-synthetic',
      'msg-agent',
      'msg-quoting',
      'msg-elsewhere',
    ];
    for (const ownerQuote of ['merge the box task', '!', 't']) {
      await expect(
        tool('ship_task', turn).invoke({ sessionId: 'sess_box', ownerQuote }),
      ).rejects.toThrow(/ownerQuote is not in any message/);
    }
    expect(shipRow()).toBeNull();
  });

  test('"merge #N" merges without a card, from what the model is shown', async () => {
    const { t, threadId, mergeCards, shipRow, tool } = await ctx();
    seedRoute(t.srv, 'coordinator');
    const { message } = sendChiefMessage(
      { db: t.srv.db, hub: t.srv.hub, user: t.srv.user },
      t.srv.team.id,
      { threadId, content: '看过了，合并 #1 吧。', clientMessageId: 'c-merge-1' },
    );
    const input = t.srv.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all()
      .at(-1);
    expect(input?.ownerMessageIds).toEqual([message.id]);
    expect(input?.content).toContain('合并 #1 吧');
    expect(input?.content).not.toContain(message.id);
    const res = await tool('ship_task', input?.ownerMessageIds ?? []).invoke({
      sessionId: 'sess_box',
      ownerQuote: '合并#1',
    });
    expect(res).toMatchObject({ ok: true });
    expect(shipRow()?.ownerMessageId).toBe(message.id);
    expect(mergeCards()).toHaveLength(0);
  });

  test('"merge when done" on a running task: the wake says so, and one request covers one merge', async () => {
    const { t, threadId, insertMsg, mergeCards, shipRow, tool, recorded } = await ctx();
    insertMsg('msg-when-done', { text: '标题改成蓝色，做完直接合并' });
    await tool('message_task', ['msg-when-done']).invoke({
      sessionId: 'sess_box',
      text: 'Make the title blue',
      mergeRequestQuote: '做完直接合并',
    });
    expect(recorded()).toBe('msg-when-done');
    await t.finishTurn(2, 'done');
    const wake = renderWakeState(t.srv.db, wakeStateToken('closing', 'todo_box'), {
      threadId,
      stepId: 'step-wake',
    });
    expect(wake).toContain('做完直接合并');
    expect(wake).toContain('The user already asked for this merge (sessionId=sess_box)');
    expect(wake).not.toContain('mergeSessionId=');

    await expect(
      tool('ship_task', []).invoke({ sessionId: 'sess_box', ownerQuote: 'merge it now' }),
    ).rejects.toThrow(/ownerQuote is not in any message/);
    expect(
      await tool('ship_task', []).invoke({ sessionId: 'sess_box', ownerQuote: '做完直接合并' }),
    ).toMatchObject({ ok: true });
    expect(shipRow()?.ownerMessageId).toBe('msg-when-done');
    expect(mergeCards()).toHaveLength(0);
    expect(recorded()).toBeNull();
  });

  test('the recorded request is enough without a quote', async () => {
    const { t, insertMsg, shipRow, tool } = await ctx();
    insertMsg('msg-when-done', { text: '做完直接合并' });
    await tool('message_task', ['msg-when-done']).invoke({
      sessionId: 'sess_box',
      text: 'Merge when done',
      mergeRequestQuote: '做完直接合并',
    });
    await t.finishTurn(2, 'done');
    expect(await tool('ship_task', []).invoke({ sessionId: 'sess_box' })).toMatchObject({
      ok: true,
    });
    expect(shipRow()?.ownerMessageId).toBe('msg-when-done');
  });

  test('dispatch_task keeps the request on the task, started or saved for later', async () => {
    const { t, insertMsg, tool } = await ctx();
    insertMsg('msg-dispatch', { text: 'fix the footer and merge once done' });
    const dispatch = tool('dispatch_task', ['msg-dispatch']);
    for (const start of [true, false]) {
      const made = (await dispatch.invoke({
        title: `Fix footer ${start}`,
        prompt: 'fix the footer and merge once done',
        projectId: 'proj_board',
        mergeRequestQuote: 'merge once done',
        ...(start ? {} : { start: false }),
      })) as { todoId: string };
      const row = t.srv.db.select().from(todo).where(eq(todo.id, made.todoId)).get();
      expect(row?.mergeRequestMessageId).toBe('msg-dispatch');
    }
    const before = t.srv.db.select().from(todo).all().length;
    await expect(
      dispatch.invoke({
        title: 'Bad quote',
        prompt: 'fix the footer',
        projectId: 'proj_board',
        mergeRequestQuote: 'ship it to production',
      }),
    ).rejects.toThrow(/mergeRequestQuote is not in any message/);
    expect(t.srv.db.select().from(todo).all()).toHaveLength(before);
  });
});
