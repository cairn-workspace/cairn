import {
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
  OAR_QUESTION_SESSION_PREFIX,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, oarSessionFollowup } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  askQuestionContentOf,
  writeQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { buildHandoffSummaryForThread } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import {
  formatSettledWorkerDecision,
  settledWorkerDecisionsBlock,
} from '../src/services/coordinator/settled-worker-decisions.js';
import { seedRoute } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board } from './task-merge-harness.js';

describe('#8563 Worker ask_user direct delivery and silent Coordinator read-only receipt', () => {
  test('Coordinator ask_user({ targetSessionId }) parks immediately without holding the turn and delivers owner answer directly to Worker with zero Coordinator wake', async () => {
    const t = await board();
    seedRoute(t.srv, 'coordinator', {
      id: 'agent_8563_a',
      provider: 'stub-gw',
      modelId: 'stub-model',
    });
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    const beforeMs = nowMs() - 1;

    const toolResult = (await testCoordinatorMcpTool(t.srv, 'ask_user', {
      threadId,
      sessionId: 'coord-session-8563',
      askUserParkMs: 10_000,
    }).invoke({
      requestId: 'ask-relayed-target-8563',
      targetSessionId: 'sess_box',
      questions: [
        {
          header: 'Deployment',
          question: 'Target staging or production?',
          options: [{ label: 'Staging' }, { label: 'Production' }],
        },
      ],
    })) as Record<string, unknown>;

    expect(toolResult.parked).toBe(true);
    expect(toolResult.routedToWorker).toBe(true);

    const cardRow = t.srv.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'ask-relayed-target-8563'))
      .get();
    const card = askQuestionContentOf(cardRow?.content);
    expect(card?.parkedAt).toBeTypeOf('number');
    expect(card?.askedFor).toContain(`${OAR_QUESTION_SESSION_PREFIX}sess_box`);

    const url = `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-relayed-target-8563/answer`;
    const res = await t.srv.app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answers: [{ header: 'Deployment', choices: ['Staging'] }] }),
    });
    expect(res.status).toBe(200);

    const followups = t.srv.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, 'sess_box'))
      .all();
    expect(followups.length).toBe(1);
    expect(followups[0]?.text).toContain('Staging');

    const wakes = t.srv.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(0);

    const settled = settledWorkerDecisionsBlock(t.srv.db, threadId, { sinceMs: beforeMs });
    expect(settled?.text).toContain(`[owner answered worker ${t.task().id}:`);
    expect(settled?.text).toContain('Staging');
    const handoff = buildHandoffSummaryForThread(t.srv.db, threadId);
    expect(handoff).toContain(`[owner answered worker ${t.task().id}:`);
    expect(handoff).toContain('Staging');
  });

  test('Worker-origin ask_user card without session marker routes answer directly to Worker session and records silent receipt without waking Coordinator', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    const beforeMs = nowMs() - 1;
    const content: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'ask-relayed-todo-only-8563',
      status: 'pending',
      todoId: t.task().id,
      origin: { kind: 'worker', todoId: t.task().id, title: t.task().title },
      questions: [
        {
          header: 'Cache',
          question: 'Use Redis or in-memory cache?',
          options: [{ label: 'Redis' }, { label: 'In-memory' }],
        },
      ],
      answers: null,
      askedFor: ['turn-relayed-8563'],
      parkedAt: nowMs(),
    };
    writeQuestion(t.srv.db, threadId, content.requestId, content, nowMs(), t.task().projectId);

    const url = `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-relayed-todo-only-8563/answer`;
    const res = await t.srv.app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answers: [{ header: 'Cache', choices: ['Redis'] }] }),
    });
    expect(res.status).toBe(200);

    const followups = t.srv.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, 'sess_box'))
      .all();
    expect(followups.length).toBe(1);
    expect(followups[0]?.text).toContain('Redis');

    const wakes = t.srv.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(0);

    const settled = settledWorkerDecisionsBlock(t.srv.db, threadId, {
      sinceMs: beforeMs,
      todoId: t.task().id,
    });
    expect(settled?.text).toContain(`[owner answered worker ${t.task().id}:`);
    expect(settled?.text).toContain('Redis');
  });

  test('formatSettledWorkerDecision handles origin.kind=worker cards without top-level todoId', () => {
    const content: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'ask-origin-only-8563',
      status: 'answered',
      origin: { kind: 'worker', todoId: 'todo_origin_8563', title: 'Origin task' },
      questions: [
        {
          header: 'Auth',
          question: 'Enable OAuth?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
      answers: [{ header: 'Auth', choices: ['Yes'] }],
      answeredAt: nowMs(),
    };
    const formatted = formatSettledWorkerDecision(content);
    expect(formatted).toContain('[owner answered worker todo_origin_8563:');
    expect(formatted).toContain('Yes');
  });
});
