import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AskUserQuestion, oarSessionCreator } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  chiefMessage,
  designVersion,
  session,
  team as teamTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  ATTACHMENT_ORPHAN_GRACE_MS,
  type GcLogger,
  sweepAttachmentBatches,
} from '../src/runtime/conversations/attachment-gc.js';
import {
  mergeQuestionAttachments,
  resolveQuestionAttachments,
} from '../src/runtime/conversations/question-attachments.js';
import {
  askQuestionContentOf,
  questionNoticeText,
  readQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board } from './task-merge-harness.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

function seedAttachment(
  srv: TestServer,
  opts: {
    id?: string;
    teamId?: string;
    createdBy?: string;
    fileName: string;
    mimeType?: string;
    storageKey?: string;
    scope?: 'spec' | 'message' | 'deliverable' | 'design';
    status?: 'pending' | 'received' | 'ready' | 'failed';
    createdAt?: number;
    todoId?: string | null;
  },
) {
  const id = opts.id ?? `att_${newRecordId().slice(0, 12)}`;
  const teamId = opts.teamId ?? srv.team.id;
  const ext = opts.fileName.split('.').pop() ?? 'bin';
  const storageKey = opts.storageKey ?? `${teamId}/${id}.${ext}`;
  srv.db
    .insert(attachmentTable)
    .values({
      id,
      teamId,
      todoId: opts.todoId ?? null,
      createdBy: opts.createdBy ?? srv.user.id,
      fileName: opts.fileName,
      mimeType: opts.mimeType ?? 'text/html',
      sizeBytes: 128,
      storageKey,
      grantId: 'grant_test',
      scope: opts.scope ?? 'deliverable',
      status: opts.status ?? 'ready',
      createdAt: opts.createdAt ?? nowMs(),
    })
    .run();
  return { id, storageKey };
}

function makeQuestion(text: string): AskUserQuestion {
  return { header: 'Review', question: text, options: [{ label: 'Approve' }] };
}

describe('question attachments resolver and wiring (#7807)', () => {
  test('enforces 403 cross-team, 400 missing/unready on explicit attachmentIds and silently degrades invalid inline refs', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);

    const otherTeamId = `team_${newRecordId().slice(0, 8)}`;
    srv.db.insert(teamTable).values({ id: otherTeamId, name: 'Other', createdAt: nowMs() }).run();

    const good = seedAttachment(srv, { fileName: 'report.html' });
    const otherTeam = seedAttachment(srv, { teamId: otherTeamId, fileName: 'secret.html' });
    const pending = seedAttachment(srv, { fileName: 'pending.html', status: 'pending' });

    expect(() =>
      resolveQuestionAttachments({
        db: srv.db,
        teamId: srv.team.id,
        questions: [makeQuestion('Check this')],
        explicitAttachmentIds: [otherTeam.id],
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));

    expect(() =>
      resolveQuestionAttachments({
        db: srv.db,
        teamId: srv.team.id,
        questions: [makeQuestion('Check this')],
        explicitAttachmentIds: ['att_missing_123'],
      }),
    ).toThrowError(expect.objectContaining({ status: 400 }));

    expect(() =>
      resolveQuestionAttachments({
        db: srv.db,
        teamId: srv.team.id,
        questions: [makeQuestion('Check this')],
        explicitAttachmentIds: [pending.id],
      }),
    ).toThrowError(expect.objectContaining({ status: 400 }));

    const resolved = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [
        makeQuestion(
          `See [Report](attachment:${good.storageKey}), [Other](attachment:${otherTeam.id}), [Pending](attachment:${pending.id}), [Ghost](attachment:att_nope)\n![block](attachment:${good.storageKey})`,
        ),
      ],
    });
    expect(resolved.questions[0]?.question).toBe(
      `See [Report](attachment:${good.id}), Other, Pending, Ghost`,
    );
    expect(resolved.attachments.map((a) => a.attachmentId)).toEqual([good.id]);
  });

  test('deduplicates same-filename deliverables to latest version with design_version seq and sorts by tier capped at 8', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);

    const sessionId = `sess_${newRecordId().slice(0, 8)}`;
    const creator = oarSessionCreator(sessionId);
    const t0 = nowMs() - 10_000;

    const reportV1 = seedAttachment(srv, {
      fileName: 'Report.html',
      createdBy: creator,
      createdAt: t0 + 1,
    });
    const reportV2 = seedAttachment(srv, {
      fileName: 'report.html',
      createdBy: creator,
      createdAt: t0 + 5,
    });
    srv.db
      .insert(designVersion)
      .values([
        {
          id: newRecordId(),
          teamId: srv.team.id,
          scopeKey: `session:${sessionId}`,
          fileName: 'report.html',
          seq: 1,
          attachmentId: reportV1.id,
          source: 'agent',
          createdBy: creator,
          createdAt: t0 + 1,
        },
        {
          id: newRecordId(),
          teamId: srv.team.id,
          scopeKey: `session:${sessionId}`,
          fileName: 'report.html',
          seq: 2,
          attachmentId: reportV2.id,
          source: 'agent',
          createdBy: creator,
          createdAt: t0 + 5,
        },
      ])
      .run();

    const explicitZip = seedAttachment(srv, {
      fileName: 'bundle.zip',
      mimeType: 'application/zip',
      createdAt: t0,
    });
    const docMd = seedAttachment(srv, {
      fileName: 'notes.md',
      mimeType: 'text/markdown',
      createdBy: creator,
      createdAt: t0 + 2,
    });
    const imgPng = seedAttachment(srv, {
      fileName: 'shot.png',
      mimeType: 'image/png',
      createdBy: creator,
      createdAt: t0 + 3,
    });
    for (let i = 0; i < 8; i++) {
      seedAttachment(srv, {
        fileName: `extra-${i}.bin`,
        mimeType: 'application/octet-stream',
        createdBy: creator,
        createdAt: t0 + 10 + i,
      });
    }

    const resolved = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      questions: [makeQuestion('Pick one')],
      explicitAttachmentIds: [explicitZip.id],
      sessionId,
      includeSessionDeliverables: true,
    });

    expect(resolved.attachments).toHaveLength(8);
    expect(resolved.attachments[0]?.attachmentId).toBe(explicitZip.id);
    expect(resolved.attachments[1]).toMatchObject({
      attachmentId: reportV2.id,
      seq: 2,
      ext: 'html',
    });
    expect(resolved.attachments[2]?.attachmentId).toBe(docMd.id);
    expect(resolved.attachments[3]?.attachmentId).toBe(imgPng.id);
    expect(resolved.attachments.some((a) => a.attachmentId === reportV1.id)).toBe(false);
  });

  test('binds latest session report on mergeCardOf and refreshes on head-moved replacement card', async () => {
    const t = await board();
    disposables.push(t.srv.dispose);
    seedRoute(t.srv, 'coordinator', { id: 'agent_m', provider: 'stub-gw', modelId: 'stub-model' });
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;

    const creator = oarSessionCreator('sess_box');
    const reportV1 = seedAttachment(t.srv, {
      fileName: 'report.html',
      createdBy: creator,
      createdAt: nowMs() - 2000,
    });

    await testCoordinatorMcpTool(t.srv, 'ask_user', {
      threadId,
      sessionId: 'coord-merge-attach',
      askUserParkMs: 0,
    }).invoke({
      requestId: 'ask-merge-att',
      mergeSessionId: 'sess_box',
      questions: [{ header: 'Merge', question: 'Merge changes?', options: [] }],
    });

    const firstCard = readQuestion(t.srv.db, threadId, 'ask-merge-att');
    expect(firstCard?.attachments?.map((a) => a.attachmentId)).toEqual([reportV1.id]);

    const reportV2 = seedAttachment(t.srv, {
      fileName: 'report.html',
      createdBy: creator,
      createdAt: nowMs() + 5000,
    });
    const store = oarStreamStoreOf(t.srv.ctx);
    t.srv.db.update(session).set({ status: 'active' }).where(eq(session.id, 'sess_box')).run();
    await store.append({
      sessionId: 'sess_box',
      runEpoch: 1,
      records: [
        {
          oarSeq: 2,
          at: nowMs(),
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            title: 'Git receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: 'cairn/task-sess_box',
              headSha: 'f'.repeat(40),
              ahead: 2,
              files: ['src/board.tsx'],
              pushed: true,
              reason: null,
            },
            text: 'Git receipt',
          },
        },
      ],
    });
    t.srv.db.update(session).set({ status: 'completed' }).where(eq(session.id, 'sess_box')).run();

    const res = await t.srv.app.request(
      `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-merge-att/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          answers: [{ header: '合并确认', choices: ['合并到主干并验收上线'] }],
        }),
      },
    );
    expect(res.status).toBe(409);

    const rows = t.srv.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    const pendingReplacement = rows
      .map((r) => askQuestionContentOf(r.content))
      .find((c) => c !== null && c.status === 'pending' && c.requestId !== 'ask-merge-att');
    expect(pendingReplacement?.attachments?.map((a) => a.attachmentId)).toEqual([reportV2.id]);
  });

  test('preserves attachments on createOrGetQuestion idempotent retry and merges on worker re-ask', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const chiefDeps = { db: srv.db, hub: srv.hub, user: srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, srv.team.id)).id;

    const a1 = seedAttachment(srv, { fileName: 'spec.html', createdAt: nowMs() - 1000 });
    const a2 = seedAttachment(srv, {
      fileName: 'chart.png',
      mimeType: 'image/png',
      createdAt: nowMs(),
    });

    const first = createOrGetQuestion(chiefDeps, {
      threadId,
      requestId: 'req-idempotent',
      questions: [makeQuestion(`Review [spec.html](attachment:${a1.id})`)],
      askedFor: [],
      attachments: [
        {
          attachmentId: a1.id,
          key: a1.storageKey,
          label: 'spec.html',
          ext: 'html',
          mimeType: 'text/html',
        },
      ],
      skipSanitize: true,
    });
    expect(first.created).toBe(true);
    expect(first.content.attachments?.map((a) => a.attachmentId)).toEqual([a1.id]);

    const retry = createOrGetQuestion(chiefDeps, {
      threadId,
      requestId: 'req-idempotent',
      questions: [makeQuestion('Different')],
      askedFor: [],
      attachments: [],
    });
    expect(retry.created).toBe(false);
    expect(retry.content.attachments?.map((a) => a.attachmentId)).toEqual([a1.id]);

    const merged = mergeQuestionAttachments(first.content.attachments, [
      {
        attachmentId: a2.id,
        key: a2.storageKey,
        label: 'chart.png',
        ext: 'png',
        mimeType: 'image/png',
      },
    ]);
    expect(merged.map((a) => a.attachmentId)).toEqual([a2.id, a1.id]);
    expect(
      mergeQuestionAttachments(
        [{ attachmentId: a1.id, key: a1.storageKey, label: 'spec.html', ext: 'html' }],
        [
          {
            attachmentId: 'att_new',
            key: `${srv.team.id}/att_new.html`,
            label: 'SPEC.html',
            ext: 'html',
          },
        ],
      ).map((a) => a.attachmentId),
    ).toEqual(['att_new']);
  });

  test('renders questionNoticeText via mentionsAsText without @ or raw markdown and retains attachments during GC', async () => {
    const notice = questionNoticeText(
      [makeQuestion('Approve [report.html](attachment:att_123) for [Build UI](todo:todo_9)?')],
      'en',
    );
    expect(notice).toContain('Approve report.html for @Build UI?');
    expect(notice).not.toContain('attachment:att_123');
    expect(notice).not.toContain('@report.html');

    const srv = await bootServer();
    disposables.push(srv.dispose);
    const chiefDeps = { db: srv.db, hub: srv.hub, user: srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, srv.team.id)).id;

    const oldTs = nowMs() - ATTACHMENT_ORPHAN_GRACE_MS - 60_000;
    const bound = seedAttachment(srv, { fileName: 'keep.html', createdAt: oldTs });
    const orphan = seedAttachment(srv, { fileName: 'drop.html', createdAt: oldTs });

    for (const item of [bound, orphan]) {
      const fullPath = join(srv.ctx.attachmentsDir, item.storageKey);
      mkdirSync(join(srv.ctx.attachmentsDir, srv.team.id), { recursive: true });
      writeFileSync(fullPath, '<html>ok</html>');
    }

    createOrGetQuestion(chiefDeps, {
      threadId,
      requestId: 'req-gc-keep',
      questions: [makeQuestion('Check deliverable')],
      askedFor: [],
      attachments: [
        { attachmentId: bound.id, key: bound.storageKey, label: 'keep.html', ext: 'html' },
      ],
      skipSanitize: true,
    });

    const logger: GcLogger = { info: () => {}, debug: () => {} };
    const gen = sweepAttachmentBatches({
      db: srv.db,
      attachmentsDir: srv.ctx.attachmentsDir,
      logger,
    });
    let step = gen.next();
    while (!step.done) step = gen.next();

    const keptRow = srv.db
      .select()
      .from(attachmentTable)
      .where(eq(attachmentTable.id, bound.id))
      .get();
    const droppedRow = srv.db
      .select()
      .from(attachmentTable)
      .where(eq(attachmentTable.id, orphan.id))
      .get();
    expect(keptRow).toBeDefined();
    expect(droppedRow).toBeUndefined();
    expect(HttpError).toBeDefined();
  });

  test('resolves per-question attachmentIds onto each question item while keeping card-level union and team checks', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const a1 = seedAttachment(srv, { fileName: 'layout.html', mimeType: 'text/html' });
    const a2 = seedAttachment(srv, { fileName: 'palette.html', mimeType: 'text/html' });
    const shared = seedAttachment(srv, { fileName: 'notes.md', mimeType: 'text/markdown' });

    const resolved = resolveQuestionAttachments({
      db: srv.db,
      teamId: srv.team.id,
      explicitAttachmentIds: [shared.id],
      questions: [
        { ...makeQuestion('Pick layout'), attachmentIds: [a1.id] },
        { ...makeQuestion('Pick palette'), attachmentIds: [a2.id] },
        makeQuestion('Any extra notes?'),
      ],
    });

    expect(resolved.questions[0]?.attachments?.map((a) => a.attachmentId)).toEqual([a1.id]);
    expect(resolved.questions[1]?.attachments?.map((a) => a.attachmentId)).toEqual([a2.id]);
    expect(resolved.questions[2]?.attachments).toBeUndefined();
    expect('attachmentIds' in (resolved.questions[0] ?? {})).toBe(false);
    expect(resolved.attachments.map((a) => a.attachmentId)).toEqual([shared.id, a1.id, a2.id]);
  });
});
