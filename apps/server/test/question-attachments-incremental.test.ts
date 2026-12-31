import { type AskUserQuestion, oarSessionCreator } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment as attachmentTable } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  resolveQuestionAttachments,
  resolveWorkerDeliverablesSince,
} from '../src/runtime/conversations/question-attachments.js';
import { forwardOarQuestion } from '../src/runtime/oar/oar-control-plane-hooks.js';
import { mergeCardOf } from '../src/runtime/tasks/merge-confirm.js';
import { bootServer, type TestServer } from './helpers.js';
import { board } from './task-merge-harness.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

function makeQuestion(text: string): AskUserQuestion {
  return {
    header: 'Pick',
    question: text,
    options: [
      { label: 'Option A', description: 'First option' },
      { label: 'Option B', description: 'Second option' },
    ],
    multiSelect: false,
  };
}

function seedSessionHtml(
  srv: TestServer,
  opts: { sessionId: string; fileName: string; createdAt: number },
) {
  const id = `att_${newRecordId().slice(0, 12)}`;
  const storageKey = `${srv.team.id}/${id}.html`;
  srv.db
    .insert(attachmentTable)
    .values({
      id,
      teamId: srv.team.id,
      todoId: null,
      createdBy: oarSessionCreator(opts.sessionId),
      fileName: opts.fileName,
      mimeType: 'text/html',
      sizeBytes: 64,
      storageKey,
      grantId: 'grant_test',
      scope: 'deliverable',
      status: 'ready',
      createdAt: opts.createdAt,
    })
    .run();
  return { id, storageKey };
}

describe('ask_user incremental attachments per round', () => {
  test('filters out prior-round HTML when deliverablesSince is set, while keeping explicit and inline refs', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const sessionId = 'sess_inc_1';
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 60_000;
    const oldHtml = seedSessionHtml(srv, { sessionId, fileName: 'old.html', createdAt: t1 });
    const newHtml = seedSessionHtml(srv, { sessionId, fileName: 'new.html', createdAt: t2 });

    const roundTwo = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion('Pick a layout for round 2')],
      sessionId,
      deliverablesSince: t2 - 1,
    });
    expect(roundTwo.attachments.map((a) => a.attachmentId)).toEqual([newHtml.id]);

    const explicitOld = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion('Compare with round 1')],
      explicitAttachmentIds: [oldHtml.id],
      sessionId,
      deliverablesSince: t2 + 10_000,
    });
    expect(explicitOld.attachments.map((a) => a.attachmentId)).toEqual([oldHtml.id]);

    const inlineOld = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion(`Revisit [old.html](attachment:${oldHtml.id})`)],
      sessionId,
      deliverablesSince: t2 + 10_000,
    });
    expect(inlineOld.attachments.map((a) => a.attachmentId)).toEqual([oldHtml.id]);
  });

  test('keeps latest version of duplicate filename in round and drops removed auto-attachments on replay', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const sessionId = 'sess_inc_2';
    const t1 = 1_700_000_100_000;
    const v1 = seedSessionHtml(srv, { sessionId, fileName: 'mock.html', createdAt: t1 });
    const v2 = seedSessionHtml(srv, { sessionId, fileName: 'mock.html', createdAt: t1 + 500 });

    const deduped = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion('Review mock.html')],
      sessionId,
      deliverablesSince: t1 - 1,
    });
    expect(deduped.attachments.map((a) => a.attachmentId)).toEqual([v2.id]);
    expect(deduped.attachments[0]?.attachmentId).not.toBe(v1.id);

    const deps = { db: srv.db, hub: srv.hub, convHub: srv.convHub, user: srv.user };
    const initial = forwardOarQuestion(deps, {
      teamId: srv.team.id,
      sessionId,
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'req-replay-v1',
        questions: [makeQuestion('Initial')],
        attachments: [
          {
            attachmentId: v1.id,
            key: v1.storageKey,
            label: 'mock.html',
            ext: 'html',
            mimeType: 'text/html',
          },
        ],
      },
    });
    expect(initial.content.attachments?.map((a) => a.attachmentId)).toEqual([v1.id]);

    const reasked = forwardOarQuestion(deps, {
      teamId: srv.team.id,
      sessionId,
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'req-replay-v2',
        questions: [makeQuestion('Updated with newer mock.html')],
        attachments: deduped.attachments,
      },
    });
    expect(reasked.requestId).toBe(initial.requestId);
    expect(reasked.content.attachments?.map((a) => a.attachmentId)).toEqual([v2.id]);
  });

  test('mergeCardOf excludes prior-round prototype HTML after an earlier ask_user round', async () => {
    const t = await board();
    disposables.push(t.srv.dispose);
    const sessionId = 'sess_box';
    const base = nowMs();
    const t1 = base - 60_000;
    const t2 = base - 30_000;
    const t3 = base - 5_000;

    seedSessionHtml(t.srv, {
      sessionId,
      fileName: 'task-hover-redesign-preview.html',
      createdAt: t1,
    });
    const deps = { db: t.srv.db, hub: t.srv.hub, convHub: t.srv.convHub, user: t.srv.user };
    forwardOarQuestion(deps, {
      teamId: t.srv.team.id,
      sessionId,
      createdAt: t2,
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'req-round1-preview',
        questions: [makeQuestion('Pick a hover redesign option')],
      },
    });
    const reportHtml = seedSessionHtml(t.srv, {
      sessionId,
      fileName: 'task-hover-acceptance-report.html',
      createdAt: t3,
    });

    const card = mergeCardOf(oarWorkerDispatchOf(t.srv.ctx), {
      sessionId,
      question: 'Merge hover redesign?',
      locale: 'zh',
    });
    expect(card.attachments?.map((a) => a.label)).toEqual(['task-hover-acceptance-report.html']);
    expect(card.attachments?.map((a) => a.attachmentId)).toEqual([reportHtml.id]);
  });

  test('isolates round boundary per worker session on the same Coordinator thread', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const t1 = 1_700_000_200_000;
    const t2 = t1 + 10_000;
    const aReport = seedSessionHtml(srv, {
      sessionId: 'sess_a',
      fileName: 'a-report.html',
      createdAt: t1,
    });
    const deps = { db: srv.db, hub: srv.hub, convHub: srv.convHub, user: srv.user };
    forwardOarQuestion(deps, {
      teamId: srv.team.id,
      sessionId: 'sess_b',
      createdAt: t2,
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'req-sess-b-round1',
        questions: [makeQuestion('Question from sibling task B')],
      },
    });

    const sinceA = resolveWorkerDeliverablesSince(srv.db, {
      teamId: srv.team.id,
      sessionId: 'sess_a',
    });
    expect(sinceA).toBeUndefined();
    const resolvedA = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion('Confirm task A')],
      sessionId: 'sess_a',
      ...(sinceA !== undefined
        ? { deliverablesSince: sinceA }
        : { includeSessionDeliverables: true }),
    });
    expect(resolvedA.attachments.map((a) => a.attachmentId)).toEqual([aReport.id]);
  });

  test('advances worker ask_user round boundary using prior ask_user card without followup row', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const sessionId = 'sess_inband_1';
    const t1 = 1_700_000_300_000;
    const t2 = t1 + 10_000;
    const t3 = t2 + 10_000;
    seedSessionHtml(srv, { sessionId, fileName: 'draft.html', createdAt: t1 });
    const deps = { db: srv.db, hub: srv.hub, convHub: srv.convHub, user: srv.user };
    forwardOarQuestion(deps, {
      teamId: srv.team.id,
      sessionId,
      createdAt: t2,
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'req-inband-round1',
        questions: [makeQuestion('Review draft.html')],
      },
    });
    const finalHtml = seedSessionHtml(srv, { sessionId, fileName: 'final.html', createdAt: t3 });

    const since = resolveWorkerDeliverablesSince(srv.db, {
      teamId: srv.team.id,
      sessionId,
      excludeRequestId: 'req-inband-round2',
    });
    expect(since).toBe(t2);
    const resolved = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion('Approve final.html')],
      sessionId,
      deliverablesSince: since,
    });
    expect(resolved.attachments.map((a) => a.attachmentId)).toEqual([finalHtml.id]);
  });
});
