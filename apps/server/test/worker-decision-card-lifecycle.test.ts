import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
  OAR_QUESTION_SESSION_PREFIX,
  OAR_SESSION_PREFIX,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  askQuestionContentOf,
  writeQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import { extractMergeRevise } from '../src/services/coordinator/coordinator-questions.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { buildHandoffSummaryForThread } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { renderWakeState, wakeStateToken } from '../src/services/coordinator/wake-state.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory/memory-files.js';
import { forwardOarQuestion } from '../src/services/oar/oar-control-plane-hooks.js';
import { relayOarWorkerInput } from '../src/services/oar/worker-dispatch-followup-relay.js';
import { projectTurnContextTraced } from '../src/services/projects/project-instructions.js';
import { mergeCardOf } from '../src/services/tasks/merge-confirm.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { bootServer, req, seedRoute } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board } from './task-merge-harness.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('#7819 dual-view ask_user delivery, bootstrap payload, supersede & preferences', () => {
  test('listTasks embeds full question.content on kind=todo entries including merge cards', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    const card = mergeCardOf(oarWorkerDispatchOf(t.srv.ctx), {
      sessionId: 'sess_box',
      question: 'Merge counter changes into main?',
      locale: 'en',
    });
    expect(card.todoId).toBe(t.task().id);
    expect(card.merge.reviseOption).toBeTruthy();
    expect(card.questions[0]?.options.some((opt) => opt.action === 'revise')).toBe(true);
    const content: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'ask-merge-bootstrap',
      status: 'pending',
      questions: card.questions,
      answers: null,
      merge: card.merge,
      ...(card.todoId !== undefined ? { todoId: card.todoId } : {}),
    };
    writeQuestion(t.srv.db, threadId, content.requestId, content, nowMs(), t.task().projectId);
    const listed = listTasks(
      { db: t.srv.db, homeDir: t.srv.ctx.homeDir, streamsDir: t.srv.ctx.dataDir },
      t.srv.team.id,
    );
    const todoEntry = listed.entries.find((e) => e.kind === 'todo' && e.id === t.task().id);
    expect(todoEntry?.kind).toBe('todo');
    if (todoEntry?.kind === 'todo') {
      expect(todoEntry.question?.requestId).toBe('ask-merge-bootstrap');
      expect(todoEntry.question?.content).toMatchObject({
        requestId: 'ask-merge-bootstrap',
        todoId: t.task().id,
        merge: expect.objectContaining({
          sessionId: 'sess_box',
          reviseOption: card.merge.reviseOption,
        }),
      });
    }
    expect(
      listed.entries.some((e) => e.kind === 'question' && e.requestId === 'ask-merge-bootstrap'),
    ).toBe(false);
  });

  test('extractMergeRevise parses plain revise choice and feedback text forms', async () => {
    const t = await board();
    const card = mergeCardOf(oarWorkerDispatchOf(t.srv.ctx), {
      sessionId: 'sess_box',
      question: 'Merge counter changes into main?',
      locale: 'zh',
    });
    const content: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'ask-revise-parse',
      status: 'pending',
      questions: card.questions,
      answers: null,
      merge: card.merge,
    };
    const reviseLabel = card.merge.reviseOption ?? '';
    expect(reviseLabel).not.toBe('');
    expect(
      extractMergeRevise(content, [
        { header: card.questions[0]?.header ?? '', choices: [reviseLabel] },
      ]),
    ).toEqual({ sessionId: 'sess_box', feedback: null });
    expect(
      extractMergeRevise(content, [
        { header: card.questions[0]?.header ?? '', text: `${reviseLabel}：把按钮改成蓝色` },
      ]),
    ).toEqual({ sessionId: 'sess_box', feedback: '把按钮改成蓝色' });
  });

  test('direct owner message cancels live non-approval Worker ask_user card with superseded_by_message and preserves approval cards', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    t.srv.db
      .update(session)
      .set({ status: 'waiting_question', parentChiefThreadId: threadId })
      .where(eq(session.id, 'sess_box'))
      .run();
    forwardOarQuestion(
      { db: t.srv.db, hub: t.srv.hub, user: t.srv.user },
      {
        teamId: t.srv.team.id,
        sessionId: 'sess_box',
        parentChiefThreadId: threadId,
        record: {
          kind: 'ask_user',
          requestId: 'ask-live-worker',
          questions: [
            {
              header: 'Theme',
              question: 'Pick a color',
              options: [{ label: 'Blue' }, { label: 'Green' }],
            },
          ],
        },
      },
    );
    const approvalContent: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'ask-approval-keep',
      status: 'pending',
      questions: [
        {
          header: 'Approve',
          question: 'Run rm -rf?',
          options: [
            { label: 'Allow', decision: 'allow-once' },
            { label: 'Deny', decision: 'refuse' },
          ],
        },
      ],
      answers: null,
      askedFor: [`${OAR_SESSION_PREFIX}sess_box`],
    };
    writeQuestion(
      t.srv.db,
      threadId,
      approvalContent.requestId,
      approvalContent,
      nowMs(),
      t.task().projectId,
    );
    await relayOarWorkerInput(
      oarWorkerDispatchOf(t.srv.ctx),
      'sess_box',
      {
        text: 'Use Ocean Blue instead',
        clientMessageId: 'owner-direct-1',
      },
      { origin: 'user' },
    );
    const qRow = t.srv.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'ask-live-worker'))
      .get();
    const qContent = askQuestionContentOf(qRow?.content);
    expect(qContent?.status).toBe('cancelled');
    expect(qContent?.cancelKind).toBe('superseded_by_message');
    expect(qContent?.supersededByMessage).toBe('Use Ocean Blue instead');
    const aRow = t.srv.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'ask-approval-keep'))
      .get();
    expect(askQuestionContentOf(aRow?.content)?.status).toBe('pending');
    const handoff = buildHandoffSummaryForThread(t.srv.db, threadId);
    expect(handoff).toContain('Use Ocean Blue instead');
  });

  test('dual-view concurrent submit settles Worker ask_user once (200 + 409) and syncs Q->A to Coordinator handoff', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    t.srv.db
      .update(session)
      .set({ status: 'waiting_question', parentChiefThreadId: threadId })
      .where(eq(session.id, 'sess_box'))
      .run();
    forwardOarQuestion(
      { db: t.srv.db, hub: t.srv.hub, user: t.srv.user },
      {
        teamId: t.srv.team.id,
        sessionId: 'sess_box',
        parentChiefThreadId: threadId,
        record: {
          kind: 'ask_user',
          requestId: 'ask-race-card',
          questions: [
            {
              header: 'Database',
              question: 'Which engine should we use?',
              options: [{ label: 'SQLite' }, { label: 'Postgres' }],
            },
          ],
        },
      },
    );
    const url = `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-race-card/answer`;
    const body = JSON.stringify({ answers: [{ header: 'Database', choices: ['Postgres'] }] });
    const [r1, r2] = await Promise.all([
      t.srv.app.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
      t.srv.app.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const handoff = buildHandoffSummaryForThread(t.srv.db, threadId);
    expect(handoff).toContain('Which engine should we use?');
    expect(handoff).toContain('Postgres');
  });

  test('wake-state forbids duplicate ask_user when open worker card exists and suggests targetSessionId fallback when none exists', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    t.srv.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.id, t.task().id)).run();
    const token = wakeStateToken('closing', t.task().id, { sessionId: 'sess_box' });
    const withoutCard = renderWakeState(t.srv.db, token, { threadId, stepId: 'step-1' });
    expect(withoutCard).toContain('targetSessionId=sess_box');
    forwardOarQuestion(
      { db: t.srv.db, hub: t.srv.hub, user: t.srv.user },
      {
        teamId: t.srv.team.id,
        sessionId: 'sess_box',
        parentChiefThreadId: threadId,
        record: {
          kind: 'ask_user',
          requestId: 'ask-open-card',
          questions: [
            {
              header: 'API',
              question: 'REST or GraphQL?',
              options: [{ label: 'REST' }, { label: 'GraphQL' }],
            },
          ],
        },
      },
    );
    const withCard = renderWakeState(t.srv.db, token, { threadId, stepId: 'step-2' });
    expect(withCard).toContain('Do NOT call ask_user again');
    expect(withCard).toContain('no_action_needed');
    expect(withCard).toContain('already_reported');
  });

  test('Coordinator fallback ask_user({ targetSessionId }) binds todoId and worker session marker', async () => {
    const t = await board();
    seedRoute(t.srv, 'coordinator', { id: 'agent_fb', provider: 'stub-gw', modelId: 'stub-model' });
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    await testCoordinatorMcpTool(t.srv, 'ask_user', {
      threadId,
      sessionId: 'coord-session-fb',
      askUserParkMs: 0,
    }).invoke({
      requestId: 'ask-fallback-target',
      targetSessionId: 'sess_box',
      questions: [
        {
          header: 'Scope',
          question: 'Include migration?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
    });
    const row = t.srv.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'ask-fallback-target'))
      .get();
    const content = askQuestionContentOf(row?.content);
    expect(content?.todoId).toBe(t.task().id);
    expect(content?.askedFor).toContain(`${OAR_QUESTION_SESSION_PREFIX}sess_box`);
  });

  test('projectTurnContextTraced injects global user communication preferences alongside project memories', async () => {
    const s = bootServer();
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-pref-'));
    tempDirs.push(dataDir);
    const res = await req(s.app, 'POST', '/api/projects', { name: 'pref-proj' });
    const projectId = ((await res.json()) as { id: string }).id;
    writeMemoryDocumentAtomic(
      { db: s.db, dataDir },
      {
        scope: { teamId: s.team.id, projectId: null },
        relPath: WORKSPACE_MARKERS.memoryIndex,
        content:
          '# Communication Preferences\nAlways reply concisely in English with bullet points.',
        actor: 'owner',
      },
    );
    writeMemoryDocumentAtomic(
      { db: s.db, dataDir },
      {
        scope: { teamId: s.team.id, projectId },
        relPath: WORKSPACE_MARKERS.memoryIndex,
        content: '# Project Notes\nUse pnpm workspaces.',
        actor: 'owner',
      },
    );
    const ctx = projectTurnContextTraced(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId,
      dataDir,
    });
    expect(ctx?.text).toContain('Always reply concisely in English with bullet points.');
    expect(ctx?.text).toContain('Use pnpm workspaces.');
    const projectless = projectTurnContextTraced(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId: null,
      dataDir,
    });
    expect(projectless?.text).toContain('Always reply concisely in English with bullet points.');
  });

  test('merge-revise feedback settles card, routes feedback to Worker, transitions to building, and syncs to Coordinator', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    const card = mergeCardOf(oarWorkerDispatchOf(t.srv.ctx), {
      sessionId: 'sess_box',
      question: 'Merge counter changes into main?',
      locale: 'zh',
    });
    const content: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'ask-merge-revise-e2e',
      status: 'pending',
      questions: card.questions,
      answers: null,
      merge: card.merge,
      ...(card.todoId !== undefined ? { todoId: card.todoId } : {}),
    };
    writeQuestion(t.srv.db, threadId, content.requestId, content, nowMs(), t.task().projectId);
    const reviseLabel = card.merge.reviseOption ?? '';
    const res = await t.srv.app.request(
      `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-merge-revise-e2e/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          answers: [
            { header: card.questions[0]?.header ?? '', text: `${reviseLabel}：把边框圆角改大一点` },
          ],
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(t.task().phase).toBe('building');
    const handoff = buildHandoffSummaryForThread(t.srv.db, threadId);
    expect(handoff).toContain('把边框圆角改大一点');
  });
});
