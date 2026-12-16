import { DELIVERABLES_MESSAGE_PREFIX } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  actionProposal,
  attachment,
  build,
  chiefMessage,
  chiefThread,
  message,
  project,
  team,
  todo,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  refuseRestrictedTurnTool,
  reportAnsweredIn,
  reportLine,
  reportNoticeId,
  reportRefCurrent,
  reportRefOfPrompt,
  restrictedTurnKind,
  turnForcesOutboundApproval,
} from '../src/services/report-turn.js';

const MAIL_PROMPT = '[wake:mail] provenance=mail:msg-1\nnew mail';
const MEMORY_EDIT_PROMPT = '[wake:wake] provenance=memory-edit:edit-42\nedit note';
const REPORT_PROMPT =
  '[wake:settle] provenance=report:todo-7\nReport todo=todo-7 build=build-1 attachment=att-1 thread=thread-1 origin=none\nGate todo=todo-7 build=build-1 phase=done attempt=0';

function seedReportFixture(db: ReturnType<typeof openMemoryDb>) {
  db.insert(team).values({ id: 'team-1', name: 'Team 1', createdAt: 1000 }).run();
  db.insert(team).values({ id: 'team-2', name: 'Team 2', createdAt: 1000 }).run();
  db.insert(project).values({ id: 'proj-1', name: 'Proj 1', teamId: 'team-1' }).run();
  db.insert(todo)
    .values({
      id: 'todo-7',
      teamId: 'team-1',
      projectId: 'proj-1',
      title: 'Fix bug',
      phase: 'done',
      phaseAt: 1000,
      seqNum: 1,
      latestBuildId: 'build-1',
    })
    .run();
  db.insert(build)
    .values({
      id: 'build-1',
      todoId: 'todo-7',
      withPlan: false,
      triggerSource: 'user',
      reportAttachmentId: 'att-1',
      createdAt: 1000,
    })
    .run();
  db.insert(chiefThread)
    .values({
      id: 'thread-1',
      chiefId: 'chief-1',
      userId: 'user-1',
      teamId: 'team-1',
      title: 'Main',
      createdAt: 1000,
      updatedAt: 1000,
      sessionId: 'sess-1',
      sessionOpenedAt: 1000,
    })
    .run();
}

describe('report-turn restricted turn classification and tool guards', () => {
  test('classifies mail, memory-edit, report, mixed-person report, and user turns', () => {
    const db = openMemoryDb();

    expect(restrictedTurnKind(db, null)).toBeNull();
    expect(restrictedTurnKind(db, 'hello coordinator')).toBeNull();
    expect(restrictedTurnKind(db, MAIL_PROMPT)).toBe('mail');
    expect(restrictedTurnKind(db, MEMORY_EDIT_PROMPT)).toBe('memory-edit');
    expect(restrictedTurnKind(db, REPORT_PROMPT)).toBe('report');
    expect(restrictedTurnKind(db, REPORT_PROMPT, ['owner-msg-1'])).toBeNull();
  });

  test('enforces allowed and disallowed tools per restricted turn kind including mail secrets, shell, and browser_act', () => {
    const db = openMemoryDb();

    expect(() => refuseRestrictedTurnTool(db, null, 'dispatch_task')).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, 'regular message', 'dispatch_task')).not.toThrow();

    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'memory_search', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'todos', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'connector_gmail', {})).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MAIL_PROMPT, 'memory_search', {
        actions: [{ kind: 'submit_secret' }],
      }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MAIL_PROMPT, 'browser_act', {
        actions: [null, 'noop', { kind: 'click' }],
      }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MAIL_PROMPT, 'browser_act', {
        actions: [null, { kind: 'submit_secret' }],
      }),
    ).toThrowError(new HttpError(403, 'mail turn cannot call browser_act'));
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'secrets', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call secrets'),
    );
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'shell', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call shell'),
    );
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'dispatch_task', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call dispatch_task'),
    );

    expect(() =>
      refuseRestrictedTurnTool(db, MEMORY_EDIT_PROMPT, 'memory_write', {}),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MEMORY_EDIT_PROMPT, 'dispatch_task', {}),
    ).toThrowError(new HttpError(403, 'memory-edit turn cannot call dispatch_task'));

    expect(() => refuseRestrictedTurnTool(db, REPORT_PROMPT, 'todos', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, REPORT_PROMPT, 'dispatch_task', {})).toThrowError(
      new HttpError(403, 'report turn cannot call dispatch_task'),
    );
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'dispatch_task', {}, ['owner-msg-1']),
    ).not.toThrow();
  });

  test('turnForcesOutboundApproval checks action-proposal provenance and untrustedTurn flags', () => {
    const db = openMemoryDb();
    db.insert(team).values({ id: 'team-1', name: 'Team 1', createdAt: 1000 }).run();
    db.insert(actionProposal)
      .values([
        {
          id: 'prop-untrusted',
          teamId: 'team-1',
          actionId: 'a1',
          targetId: 't1',
          inputJson: JSON.stringify({ untrustedTurn: true }),
          inputHash: 'h1',
          status: 'pending',
          expiresAt: 9999,
          createdAt: 1000,
        },
        {
          id: 'prop-trusted',
          teamId: 'team-1',
          actionId: 'a2',
          targetId: 't2',
          inputJson: JSON.stringify({ untrustedTurn: false }),
          inputHash: 'h2',
          status: 'pending',
          expiresAt: 9999,
          createdAt: 1000,
        },
        {
          id: 'prop-bad-json',
          teamId: 'team-1',
          actionId: 'a3',
          targetId: 't3',
          inputJson: '{not-valid-json',
          inputHash: 'h3',
          status: 'pending',
          expiresAt: 9999,
          createdAt: 1000,
        },
      ])
      .run();

    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:prop-untrusted\nhi'),
    ).toBe(true);
    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:prop-trusted\nhi'),
    ).toBe(false);
    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:prop-bad-json\nhi'),
    ).toBe(true);
    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:missing-prop\nhi'),
    ).toBe(false);
    expect(turnForcesOutboundApproval(db, '[wake:wake] provenance=other:prop-untrusted\nhi')).toBe(
      false,
    );
  });

  test('reportLine and reportRefOfPrompt round-trip origin none/thread and reject malformed prompts', () => {
    const noOrigin = {
      todoId: 'todo-7',
      buildId: 'build-1',
      attachmentId: 'att-1',
      threadId: 'thread-1',
      originThreadId: null,
    };
    const withOrigin = { ...noOrigin, originThreadId: 'origin/thread 2' };

    expect(reportLine(noOrigin)).toContain('origin=none');
    expect(reportLine(withOrigin)).toContain('origin=thread:origin%2Fthread%202');

    const promptNoOrigin = `[wake:settle] provenance=report:todo-7\n${reportLine(noOrigin)}\nGate todo=todo-7 build=build-1 phase=done attempt=0`;
    expect(reportRefOfPrompt(promptNoOrigin)).toEqual(noOrigin);

    const promptWithOrigin = `[wake:settle] provenance=report:todo-7\n${reportLine(withOrigin)}\nGate todo=todo-7 build=build-1 phase=done attempt=1`;
    expect(reportRefOfPrompt(promptWithOrigin)).toEqual(withOrigin);

    expect(reportRefOfPrompt('[wake:settle] provenance=report:todo-7\nmissing line')).toBeNull();
    expect(
      reportRefOfPrompt(
        '[wake:settle] provenance=report:todo-7\nReport todo=todo-7 build=build-1 attachment=att-1 thread=thread-1 origin=thread:%E0%A4%A\nGate todo=todo-7 build=build-1 phase=done attempt=0',
      ),
    ).toBeNull();
  });

  test('report turn allows scoped attachment, deliverables, message_thread, and single-todo completion', () => {
    const db = openMemoryDb();

    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 'att-1' }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 123 }),
    ).toThrowError(new HttpError(403, 'report turn cannot call attachment'));
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 'att-missing' }),
    ).toThrowError(new HttpError(403, 'report turn cannot call attachment'));

    seedReportFixture(db);
    db.insert(attachment)
      .values({
        id: 'att-1',
        teamId: 'team-1',
        createdBy: 'worker',
        fileName: 'report.md',
        mimeType: 'text/markdown',
        sizeBytes: 100,
        storageKey: 'key/report-1',
        grantId: 'grant-1',
        scope: 'deliverable',
        status: 'ready',
        createdAt: 1000,
      })
      .run();

    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 'key/report-1' }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 'att-unrelated' }),
    ).toThrowError(new HttpError(403, 'report turn cannot call attachment'));

    const deliverablesPayload = {
      kind: 'deliverables',
      items: [
        {
          attachmentId: 'att-deliv-1',
          kind: 'page',
          name: 'index.html',
          sizeBytes: 42,
          attachmentToken: 'tok-1',
        },
      ],
      skipped: [],
    };
    db.insert(message)
      .values({
        id: `${DELIVERABLES_MESSAGE_PREFIX}build-1`,
        conversationId: 'conv-1',
        role: 'assistant',
        content: deliverablesPayload,
        createdAt: 1000,
      })
      .run();

    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 'att-deliv-1' }),
    ).not.toThrow();

    db.update(message)
      .set({ content: JSON.stringify(deliverablesPayload) })
      .where(eq(message.id, `${DELIVERABLES_MESSAGE_PREFIX}build-1`))
      .run();
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'attachment', { attachmentId: 'att-deliv-1' }),
    ).not.toThrow();

    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'message_thread', { todoId: 'todo-7' }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'message_thread', { todoId: 'todo-other' }),
    ).toThrowError(new HttpError(403, 'report turn cannot call message_thread'));

    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'complete_todos', { todoIds: ['todo-7'] }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'archive_todos', { todoIds: ['todo-7'] }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'complete_todos', {
        todoIds: ['todo-7', 'todo-8'],
      }),
    ).toThrowError(new HttpError(403, 'report turn cannot call complete_todos'));
    expect(() =>
      refuseRestrictedTurnTool(db, REPORT_PROMPT, 'archive_todos', { todoIds: ['todo-other'] }),
    ).toThrowError(new HttpError(403, 'report turn cannot call archive_todos'));
  });

  test('reportRefCurrent and reportAnsweredIn validate live todo, thread, build, and notice state', () => {
    const db = openMemoryDb();
    seedReportFixture(db);
    db.insert(chiefThread)
      .values({
        id: 'thread-other-team',
        chiefId: 'chief-2',
        userId: 'user-2',
        teamId: 'team-2',
        title: 'Other',
        createdAt: 1000,
        updatedAt: 1000,
        sessionId: 'sess-2',
        sessionOpenedAt: 1000,
      })
      .run();

    const ref = {
      todoId: 'todo-7',
      buildId: 'build-1',
      attachmentId: 'att-1',
      threadId: 'thread-1',
      originThreadId: null,
    };

    expect(reportRefCurrent(db, ref)).toBe(true);
    expect(reportRefCurrent(db, { ...ref, todoId: 'todo-missing' })).toBe(false);
    expect(reportRefCurrent(db, { ...ref, threadId: 'thread-missing' })).toBe(false);
    expect(reportRefCurrent(db, { ...ref, threadId: 'thread-other-team' })).toBe(false);
    expect(reportRefCurrent(db, { ...ref, buildId: 'build-other' })).toBe(false);
    expect(reportRefCurrent(db, { ...ref, attachmentId: 'att-other' })).toBe(false);

    db.update(todo).set({ phase: 'building' }).where(eq(todo.id, 'todo-7')).run();
    expect(reportRefCurrent(db, ref)).toBe(false);

    expect(reportAnsweredIn(db, 'thread-1', { id: 'todo-7', latestBuildId: null })).toBe(false);
    expect(reportAnsweredIn(db, 'thread-1', { id: 'todo-7', latestBuildId: 'build-1' })).toBe(
      false,
    );

    db.insert(chiefMessage)
      .values({
        id: reportNoticeId('thread-1', ref),
        threadId: 'thread-1',
        role: 'assistant',
        content: 'done',
        createdAt: 2000,
      })
      .run();
    expect(reportAnsweredIn(db, 'thread-1', { id: 'todo-7', latestBuildId: 'build-1' })).toBe(true);

    db.update(build).set({ reportAttachmentId: null }).where(eq(build.id, 'build-1')).run();
    expect(reportAnsweredIn(db, 'thread-1', { id: 'todo-7', latestBuildId: 'build-1' })).toBe(
      false,
    );
  });
});
