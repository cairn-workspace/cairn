import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  build as buildTable,
  chiefMessage as chiefMessageTable,
  chiefThread as chiefThreadTable,
  composerDraft as composerDraftTable,
  designVersion as designVersionTable,
  message as messageTable,
  plan as planTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  ATTACHMENT_ORPHAN_GRACE_MS,
  ATTACHMENT_PENDING_TTL_MS,
  type GcLogger,
  sweepAttachmentBatches,
  sweepStepSessions,
  sweepUploadParts,
  TEAM_ATTACHMENTS_QUOTA_BYTES,
} from '../src/runtime/conversations/attachment-gc.js';
import { bootServer, req, type TestServer } from './helpers.js';

function sweepAttachments(deps: Parameters<typeof sweepAttachmentBatches>[0], now?: number) {
  const batches = sweepAttachmentBatches(deps, now);
  let result = batches.next();
  while (!result.done) result = batches.next();
  return result.value;
}

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

const DAY = 24 * 60 * 60 * 1000;

function makeLogger(): GcLogger & { infos: string[]; debugs: string[] } {
  const infos: string[] = [];
  const debugs: string[] = [];
  return {
    infos,
    debugs,
    info: (_meta: unknown, msg: string) => {
      infos.push(msg);
    },
    debug: (_meta: unknown, msg: string) => {
      debugs.push(msg);
    },
  };
}

function putAttachment(
  s: TestServer,
  opts: {
    status?: 'pending' | 'ready';
    createdAgo?: number;
    fileName?: string;
    bytes?: Uint8Array;
    scope?: 'spec' | 'message';
  } = {},
): { id: string; key: string } {
  const id = newRecordId();
  const fileName = opts.fileName ?? 'note.md';
  const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1) : 'md';
  const key = `${s.team.id}/${id}.${ext}`;
  const bytes = opts.bytes ?? new TextEncoder().encode('# hello\n');
  s.db
    .insert(attachmentTable)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName,
      mimeType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      storageKey: key,
      grantId: newRecordId(),
      scope: opts.scope ?? 'message',
      status: opts.status ?? 'ready',
      createdAt: Date.now() - (opts.createdAgo ?? 0),
    })
    .run();
  if ((opts.status ?? 'ready') === 'ready') {
    mkdirSync(join(s.attachmentsDir, s.team.id), { recursive: true });
    writeFileSync(join(s.attachmentsDir, key), bytes);
  }
  return { id, key };
}

function tokenFor(fileName: string, key: string): string {
  return `![${fileName}](attachment:${key})`;
}

function putTodo(s: TestServer, spec: string): string {
  const todoId = newRecordId();
  const projectId = newRecordId();
  s.db.insert(projectTable).values({ id: projectId, name: 'gc', teamId: s.team.id }).run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: 'gc target',
      spec,
      phaseAt: Date.now(),
      seqNum: 1,
    })
    .run();
  return todoId;
}

function rowOf(s: TestServer, id: string) {
  return s.db.select().from(attachmentTable).where(eq(attachmentTable.id, id)).get();
}

describe('attachment gc -- unreferenced ready items', () => {
  test('past grace -> file + row collected, stats record orphan + bytes', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const log = makeLogger();
    const { id, key } = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: log },
      Date.now(),
    );
    expect(stats.orphan).toBe(1);
    expect(stats.pending).toBe(0);
    expect(stats.reclaimedBytes).toBeGreaterThan(0);
    expect(rowOf(s, id)).toBeUndefined();
    expect(existsSync(join(s.attachmentsDir, key))).toBe(false);
    expect(log.infos.length).toBeGreaterThanOrEqual(1);
  });

  test('within grace -> kept (file + row both present, stats all zero)', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const log = makeLogger();
    const { id, key } = putAttachment(s, { createdAgo: DAY });
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: log },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(stats.pending).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
    expect(existsSync(join(s.attachmentsDir, key))).toBe(true);
  });
});

describe('attachment gc -- anything referenced is kept', () => {
  test('todo.spec whole-line token reference -> untouched', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id, key } = putAttachment(s, {
      createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY,
    });
    putTodo(s, `需求正文\n${tokenFor('note.md', key)}\n`);
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
    expect(existsSync(join(s.attachmentsDir, key))).toBe(true);
  });

  test('reference inside message.content JSON -> untouched', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id, key } = putAttachment(s, {
      createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY,
    });
    s.db
      .insert(messageTable)
      .values({
        id: newRecordId(),
        conversationId: 'conv-gc',
        role: 'user',
        content: { text: `看这张图\n${tokenFor('note.md', key)}` },
        createdAt: Date.now(),
      })
      .run();
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
  });

  test('inline token (not whole-line shape) -> still counts as a reference, untouched', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id } = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    putTodo(s, `正文里顺手一提 ${tokenFor('note.md', `${s.team.id}/${id}.md`)} 别删`);
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
  });

  test('chief_message reference -> untouched', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id, key } = putAttachment(s, {
      createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY,
    });
    const threadId = `chief-${newRecordId()}`;
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: `chief-${s.user.id}-${s.team.id}`,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'gc thread',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sessionId: 'sess-gc',
        sessionOpenedAt: Date.now(),
      })
      .run();
    s.db
      .insert(chiefMessageTable)
      .values({
        id: newRecordId(),
        threadId,
        role: 'user',
        content: { text: tokenFor('note.md', key) },
        createdAt: Date.now(),
      })
      .run();
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
  });

  test('plan reference -> untouched', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const b = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const todoId = putTodo(s, 'plan host');
    const buildId = newRecordId();
    s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId,
        withPlan: true,
        triggerSource: 'user',
        createdAt: Date.now(),
      })
      .run();
    s.db
      .insert(planTable)
      .values({
        id: newRecordId(),
        buildId,
        version: 1,
        content: `方案\n${tokenFor('b.md', b.key)}`,
        createdAt: Date.now(),
      })
      .run();
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, b.id)).toBeTruthy();
  });
});

describe('attachment gc -- delete-task semantics (R1)', () => {
  test('deleting the task itself does not touch attachments; orphans collected after grace', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id, key } = putAttachment(s, {
      createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY,
    });
    const todoId = putTodo(s, `带图任务\n${tokenFor('note.md', key)}\n`);
    const { deleteTodo } = await import('../src/runtime/tasks/todos.js');
    const deleted = deleteTodo({ db: s.db, hub: s.hub, user: s.user }, todoId);
    expect(deleted).toBe(true);
    expect(rowOf(s, id)).toBeTruthy();
    expect(existsSync(join(s.attachmentsDir, key))).toBe(true);
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(1);
    expect(rowOf(s, id)).toBeUndefined();
  });

  test('task deleted but attachment still referenced elsewhere -> untouched', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id } = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const todoId = putTodo(s, `任务A\n${tokenFor('note.md', `${s.team.id}/${id}.md`)}\n`);
    putTodo(s, `任务B转发的同一张图\n${tokenFor('note.md', `${s.team.id}/${id}.md`)}\n`);
    const { deleteTodo } = await import('../src/runtime/tasks/todos.js');
    deleteTodo({ db: s.db, hub: s.hub, user: s.user }, todoId);
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
  });
});

describe('attachment gc -- pending items', () => {
  test('pending past 24h -> row collected (no file, no reference, grant dead)', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id } = putAttachment(s, {
      status: 'pending',
      createdAgo: ATTACHMENT_PENDING_TTL_MS + DAY,
    });
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.pending).toBe(1);
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, id)).toBeUndefined();
  });

  test('fresh pending -> kept (upload in flight)', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { id } = putAttachment(s, { status: 'pending', createdAgo: 60_000 });
    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      Date.now(),
    );
    expect(stats.pending).toBe(0);
    expect(rowOf(s, id)).toBeTruthy();
  });
});

describe('attachment gc -- quota (R4: admission gate, referenced items not deleted)', () => {
  test('grant -> 400 when team usage is at the limit; old items unaffected', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    s.db
      .insert(attachmentTable)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        createdBy: s.user.id,
        fileName: 'hog.bin',
        mimeType: 'text/plain',
        sizeBytes: TEAM_ATTACHMENTS_QUOTA_BYTES,
        storageKey: `${s.team.id}/${newRecordId()}.txt`,
        grantId: newRecordId(),
        scope: 'message',
        status: 'ready',
        createdAt: Date.now(),
      })
      .run();
    const res = await req(s.app, 'POST', '/api/uploads/grant', {
      kind: 'attachment',
      fileName: 'one-more.md',
      mimeType: 'text/markdown',
      size: 8,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/quota/);
  });
});

describe('attachment gc -- scheduler cadence', () => {
  test('scheduler lookup plans use indexes for bounded tick scans', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const schedulePlan = s.db.all(
      sql`EXPLAIN QUERY PLAN SELECT * FROM schedule WHERE nextRunAt IS NOT NULL AND nextRunAt <= 1`,
    ) as Array<{ detail: string }>;
    const notificationPlan = s.db.all(
      sql`EXPLAIN QUERY PLAN SELECT notification.id FROM notification INNER JOIN chief_thread ON notification.entityId = chief_thread.id WHERE notification.type = 'chief_message' AND notification.readAt IS NULL`,
    ) as Array<{ detail: string }>;
    expect(schedulePlan.some((row) => row.detail.includes('schedule_nextRunAt_idx'))).toBe(true);
    expect(
      notificationPlan.some((row) => row.detail.includes('notification_type_readAt_idx')),
    ).toBe(true);
  });
});

function jsonUnicodeEscapeFirst(value: string): string {
  const hex = value.charCodeAt(0).toString(16).padStart(4, '0');
  return `\\u${hex}${value.slice(1)}`;
}

describe('attachment gc -- corpus, batches, upload parts & step sessions', () => {
  test('tool attachmentId, composer_draft, design_version, and JSON-escaped message/chief_message keep ready items', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();

    const byToolId = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    putTodo(s, JSON.stringify({ attachmentId: byToolId.id }));

    const byDraft = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    s.db
      .insert(composerDraftTable)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        userId: s.user.id,
        scope: 'chief:draft-gc',
        content: `draft markdown ${tokenFor('note.md', byDraft.key)}`,
        updatedAt: now,
      })
      .run();

    const byDesign = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    s.db
      .insert(designVersionTable)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        scopeKey: 'thread:gc',
        fileName: 'mock.html',
        seq: 1,
        attachmentId: byDesign.id,
        source: 'agent',
        createdBy: s.user.id,
        createdAt: now,
      })
      .run();

    const byEscapedMsg = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const escapedMsgJson = `{"text":"attachment:${s.team.id}/${jsonUnicodeEscapeFirst(byEscapedMsg.id)}.md"}`;
    s.db.run(
      sql`insert into message (id, conversationId, role, content, createdAt) values (${newRecordId()}, 'conv-esc', 'user', ${escapedMsgJson}, ${now})`,
    );

    const byEscapedChief = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const threadId = `chief-${newRecordId()}`;
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: `chief-${s.user.id}-${s.team.id}`,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'gc escaped thread',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-gc-esc',
        sessionOpenedAt: now,
      })
      .run();
    const escapedChiefJson = `{"text":"attachment:${s.team.id}/${jsonUnicodeEscapeFirst(byEscapedChief.id)}.md"}`;
    s.db.run(
      sql`insert into chief_message (id, threadId, role, content, createdAt) values (${newRecordId()}, ${threadId}, 'user', ${escapedChiefJson}, ${now})`,
    );

    const stats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      now,
    );
    expect(stats.orphan).toBe(0);
    expect(rowOf(s, byToolId.id)).toBeTruthy();
    expect(rowOf(s, byDraft.id)).toBeTruthy();
    expect(rowOf(s, byDesign.id)).toBeTruthy();
    expect(rowOf(s, byEscapedMsg.id)).toBeTruthy();
    expect(rowOf(s, byEscapedChief.id)).toBeTruthy();
  });

  test('multi-batch sweep reaps when database is quiet and defers on concurrent writes', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const projectId = newRecordId();
    s.db.insert(projectTable).values({ id: projectId, name: 'gc-batch', teamId: s.team.id }).run();
    for (let i = 0; i < 130; i += 1) {
      s.db
        .insert(todoTable)
        .values({
          id: `todo-batch-${String(i).padStart(4, '0')}`,
          teamId: s.team.id,
          projectId,
          title: `batch ${i}`,
          spec: 'plain spec',
          phaseAt: now,
          seqNum: i + 1,
        })
        .run();
    }

    const orphanQuiet = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const quietStats = sweepAttachments(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      now,
    );
    expect(quietStats.orphan).toBe(1);
    expect(rowOf(s, orphanQuiet.id)).toBeUndefined();

    const orphanDeferred = putAttachment(s, { createdAgo: ATTACHMENT_ORPHAN_GRACE_MS + DAY });
    const log = makeLogger();
    const gen = sweepAttachmentBatches(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: log },
      now,
    );
    const first = gen.next();
    expect(first.done).toBe(false);
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-concurrent-write',
        teamId: s.team.id,
        projectId,
        title: 'concurrent',
        spec: 'new write',
        phaseAt: now,
        seqNum: 999,
      })
      .run();
    const second = gen.next();
    expect(second.done).toBe(true);
    expect(second.value).toEqual({ pending: 0, orphan: 0, expired: 0, reclaimedBytes: 0 });
    expect(rowOf(s, orphanDeferred.id)).toBeTruthy();
    expect(log.infos.some((m) => m.includes('deferred'))).toBe(true);
  });

  test('sweepUploadParts removes only expired .part files and keeps fresh uploads', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const teamDir = join(s.attachmentsDir, s.team.id);
    mkdirSync(teamDir, { recursive: true });
    const stalePart = join(teamDir, 'upload.bin.part-0123456789abcdef');
    const freshPart = join(teamDir, 'upload.bin.part-fedcba9876543210');
    writeFileSync(stalePart, 'stale');
    writeFileSync(freshPart, 'fresh');
    const oldDate = new Date(now - 60 * 60 * 1000);
    utimesSync(stalePart, oldDate, oldDate);

    const removed = sweepUploadParts(
      { attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      now,
    );
    expect(removed).toBe(1);
    expect(existsSync(stalePart)).toBe(false);
    expect(existsSync(freshPart)).toBe(true);
  });

  test('sweepStepSessions preserves active session logs and reaps expired completed ones', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const activeId = newRecordId();
    const doneId = newRecordId();
    s.db
      .insert(sessionTable)
      .values([
        {
          id: activeId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          status: 'active',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: doneId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          status: 'completed',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const sessionsDir = join(s.attachmentsDir, 'step-sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const activeFile = join(sessionsDir, `${activeId}.jsonl`);
    const doneFile = join(sessionsDir, `${doneId}.jsonl`);
    writeFileSync(activeFile, '{"ok":true}\n');
    writeFileSync(doneFile, '{"done":true}\n');
    const oldDate = new Date(now - ATTACHMENT_ORPHAN_GRACE_MS - DAY);
    utimesSync(activeFile, oldDate, oldDate);
    utimesSync(doneFile, oldDate, oldDate);

    const stats = sweepStepSessions(
      { db: s.db, attachmentsDir: s.attachmentsDir, logger: makeLogger() },
      now,
    );
    expect(stats.orphan).toBe(1);
    expect(stats.reclaimedBytes).toBeGreaterThan(0);
    expect(existsSync(activeFile)).toBe(true);
    expect(existsSync(doneFile)).toBe(false);
  });
});
