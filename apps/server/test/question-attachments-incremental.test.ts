import { ASK_USER_QUESTION_KIND, type AskUserQuestion, oarSessionCreator } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment as attachmentTable, machine } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  bindWorkerQuestionAttachments,
  resolveQuestionAttachments,
} from '../src/services/conversations/question-attachments.js';
import {
  readQuestion,
  writeQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import { answerQuestion } from '../src/services/coordinator/coordinator-questions.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

function seedMachine(s: TestServer, name: string): { id: string; token: string } {
  const id = insertMachine(s, { name });
  const token = `tok-${id}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, id))
    .run();
  return { id, token };
}

function seedDeliverable(
  srv: TestServer,
  opts: {
    id: string;
    sessionId: string;
    fileName: string;
    createdAt: number;
  },
) {
  srv.db
    .insert(attachmentTable)
    .values({
      id: opts.id,
      teamId: srv.team.id,
      todoId: null,
      createdBy: oarSessionCreator(opts.sessionId),
      fileName: opts.fileName,
      mimeType: 'text/html',
      sizeBytes: 128,
      storageKey: `${srv.team.id}/${opts.id}.html`,
      grantId: 'grant_test',
      scope: 'deliverable',
      status: 'ready',
      createdAt: opts.createdAt,
    })
    .run();
}

const SAMPLE_QUESTIONS: AskUserQuestion[] = [
  {
    header: 'Decision',
    question: 'Which option should we proceed with?',
    options: [
      { label: 'Option A', description: 'First choice' },
      { label: 'Option B', description: 'Second choice' },
    ],
    multiSelect: false,
  },
];

describe('issue #8055: incremental ask_user attachments', () => {
  test('resolveQuestionAttachments filters auto deliverables by deliverablesSinceMs while honoring explicitAttachmentIds', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const sessionId = `sess_${newRecordId().slice(0, 8)}`;
    const t0 = nowMs();
    seedDeliverable(srv, {
      id: 'att_old',
      sessionId,
      fileName: 'round1.html',
      createdAt: t0 - 5000,
    });
    seedDeliverable(srv, {
      id: 'att_new',
      sessionId,
      fileName: 'round2.html',
      createdAt: t0 - 500,
    });

    const round2 = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: SAMPLE_QUESTIONS,
      sessionId,
      includeSessionDeliverables: true,
      deliverablesSinceMs: t0 - 2000,
    });
    expect(round2.attachments.map((a) => a.attachmentId)).toEqual(['att_new']);

    const explicitOld = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: SAMPLE_QUESTIONS,
      sessionId,
      includeSessionDeliverables: true,
      deliverablesSinceMs: t0,
      explicitAttachmentIds: ['att_old'],
    });
    expect(explicitOld.attachments.map((a) => a.attachmentId)).toEqual(['att_old']);
  });

  test('bindWorkerQuestionAttachments with replaceAttachments drops stale attachments on same requestId replay', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const chiefDeps = { db: srv.db, hub: srv.hub, user: srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, srv.team.id)).id;
    const reqId = `q_${newRecordId().slice(0, 8)}`;
    const t0 = nowMs();
    writeQuestion(
      srv.db,
      threadId,
      reqId,
      {
        kind: ASK_USER_QUESTION_KIND,
        requestId: reqId,
        status: 'pending',
        answers: [],
        questions: SAMPLE_QUESTIONS,
        attachments: [
          {
            attachmentId: 'att_stale',
            key: `${srv.team.id}/att_stale.html`,
            label: 'stale.html',
            ext: 'html',
            mimeType: 'text/html',
          },
        ],
      },
      t0 - 1000,
      null,
    );
    const next = bindWorkerQuestionAttachments(chiefDeps, {
      threadId,
      requestId: reqId,
      resolved: {
        questions: SAMPLE_QUESTIONS,
        attachments: [
          {
            attachmentId: 'att_fresh',
            key: `${srv.team.id}/att_fresh.html`,
            label: 'fresh.html',
            ext: 'html',
            mimeType: 'text/html',
          },
        ],
      },
      createdAt: t0,
      replaceAttachments: true,
    });
    expect(next?.attachments?.map((a) => a.attachmentId)).toEqual(['att_fresh']);
    const persisted = readQuestion(srv.db, threadId, reqId);
    expect(persisted?.attachments?.map((a) => a.attachmentId)).toEqual(['att_fresh']);
  });

  test('machine /oar/questions only attaches deliverables created after the prior ask_user round', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const runner = seedMachine(srv, 'mac-q');
    const chiefDeps = { db: srv.db, hub: srv.hub, user: srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, srv.team.id)).id;
    const store = oarStreamStoreOf(srv.ctx);
    const created = await store.createSessionIfAbsent({
      teamId: srv.team.id,
      machineId: runner.id,
      kind: 'worker',
      runtime: 'antigravity',
      parentChiefThreadId: threadId,
    });
    const sessionId = created.session.id;
    const t0 = nowMs();

    seedDeliverable(srv, { id: 'att_r1', sessionId, fileName: 'v1.html', createdAt: t0 - 5000 });
    const pending1 = srv.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: { authorization: `Bearer ${runner.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req_round_1',
        questions: SAMPLE_QUESTIONS,
      }),
    });
    for (let i = 0; i < 40 && readQuestion(srv.db, threadId, 'req_round_1') === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      readQuestion(srv.db, threadId, 'req_round_1')?.attachments?.map((a) => a.attachmentId),
    ).toEqual(['att_r1']);
    answerQuestion(chiefDeps, {
      threadId,
      requestId: 'req_round_1',
      answers: [{ header: 'Decision', choices: ['Option A'] }],
    });
    expect((await pending1).status).toBe(200);

    seedDeliverable(srv, { id: 'att_r2', sessionId, fileName: 'v2.html', createdAt: nowMs() + 50 });
    const pending2 = srv.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: { authorization: `Bearer ${runner.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req_round_2',
        questions: SAMPLE_QUESTIONS,
      }),
    });
    for (let i = 0; i < 40 && readQuestion(srv.db, threadId, 'req_round_2') === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      readQuestion(srv.db, threadId, 'req_round_2')?.attachments?.map((a) => a.attachmentId),
    ).toEqual(['att_r2']);
    answerQuestion(chiefDeps, {
      threadId,
      requestId: 'req_round_2',
      answers: [{ header: 'Decision', choices: ['Option B'] }],
    });
    expect((await pending2).status).toBe(200);
  });
});
