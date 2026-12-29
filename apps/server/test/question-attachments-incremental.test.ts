import { type AskUserQuestion, oarSessionCreator } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment as attachmentTable } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  bindWorkerQuestionAttachments,
  resolveQuestionAttachments,
} from '../src/services/conversations/question-attachments.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { bootServer, type TestServer } from './helpers.js';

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

    const chiefDeps = { db: srv.db, hub: srv.hub, user: srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, srv.team.id)).id;
    createOrGetQuestion(chiefDeps, {
      threadId,
      requestId: 'req-replay-clean',
      questions: [makeQuestion('Initial')],
      askedFor: [],
      attachments: [
        {
          attachmentId: v1.id,
          key: v1.storageKey,
          label: 'mock.html',
          ext: 'html',
          mimeType: 'text/html',
        },
      ],
      skipSanitize: true,
    });

    const replayed = bindWorkerQuestionAttachments(chiefDeps, {
      threadId,
      requestId: 'req-replay-clean',
      createdAt: nowMs(),
      resolved: {
        questions: [makeQuestion('Updated with no auto files in window')],
        attachments: [],
      },
    });
    expect(replayed?.attachments).toBeUndefined();
  });
});
