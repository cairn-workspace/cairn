import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, coordinatorInput, project } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

function seedThreadWithPendingMessage(
  s: ReturnType<typeof bootServer>,
  opts: {
    projectId: string | null;
    projectArchivedAt?: number | null;
    threadId: string;
    threadArchivedAt?: number | null;
    messageId: string;
    inputId: string;
  },
) {
  const now = Date.now();
  if (opts.projectId !== null) {
    s.db
      .insert(project)
      .values({
        id: opts.projectId,
        teamId: s.team.id,
        name: `Project ${opts.projectId}`,
        archivedAt: opts.projectArchivedAt ?? null,
      })
      .run();
  }
  const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
  const chiefId = chiefRow?.id ?? `chief-${s.team.id}`;
  if (chiefRow === undefined) {
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        lastTurnAt: null,
        createdAt: now,
      })
      .run();
  }
  s.db
    .insert(chiefThread)
    .values({
      id: opts.threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: `Thread ${opts.threadId}`,
      createdAt: now,
      updatedAt: now,
      archivedAt: opts.threadArchivedAt ?? null,
      lastTurnAt: null,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: opts.messageId,
      threadId: opts.threadId,
      role: 'user',
      content: 'queued user message',
      createdAt: now,
    })
    .run();
  s.db
    .insert(coordinatorInput)
    .values({
      id: opts.inputId,
      threadId: opts.threadId,
      stepId: opts.inputId,
      kind: 'initial',
      state: 'pending',
      ownerMessageIds: [opts.messageId],
      content: 'queued user message',
      createdAt: now,
    })
    .run();
}

describe('chief archived thread and project write guards', () => {
  test('rejects side-question, steer, and withdraw with 409 when project is archived', async () => {
    const s = bootServer();
    try {
      seedThreadWithPendingMessage(s, {
        projectId: 'proj-archived',
        projectArchivedAt: Date.now(),
        threadId: 'thread-archived-proj',
        threadArchivedAt: null,
        messageId: 'msg-archived-proj',
        inputId: 'input-archived-proj',
      });

      const sideRes = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/chief/threads/thread-archived-proj/side-question`,
        { question: 'still writable?' },
      );
      expect(sideRes.status).toBe(409);

      const steerRes = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/chief/threads/thread-archived-proj/messages/msg-archived-proj/steer`,
      );
      expect(steerRes.status).toBe(409);

      const delRes = await req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/chief/threads/thread-archived-proj/messages/msg-archived-proj`,
      );
      expect(delRes.status).toBe(409);

      expect(
        s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'msg-archived-proj')).get(),
      ).toBeDefined();
      expect(
        s.db
          .select()
          .from(coordinatorInput)
          .where(eq(coordinatorInput.id, 'input-archived-proj'))
          .get()?.state,
      ).toBe('pending');
    } finally {
      s.dispose();
    }
  });

  test('rejects side-question, steer, and withdraw with 409 when chief thread is archived', async () => {
    const s = bootServer();
    try {
      seedThreadWithPendingMessage(s, {
        projectId: null,
        threadId: 'thread-archived-only',
        threadArchivedAt: Date.now(),
        messageId: 'msg-archived-only',
        inputId: 'input-archived-only',
      });

      const sideRes = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/chief/threads/thread-archived-only/side-question`,
        { question: 'still writable?' },
      );
      expect(sideRes.status).toBe(409);

      const steerRes = await req(
        s.app,
        'POST',
        `/api/teams/${s.team.id}/chief/threads/thread-archived-only/messages/msg-archived-only/steer`,
      );
      expect(steerRes.status).toBe(409);

      const delRes = await req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/chief/threads/thread-archived-only/messages/msg-archived-only`,
      );
      expect(delRes.status).toBe(409);

      expect(
        s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'msg-archived-only')).get(),
      ).toBeDefined();
      expect(
        s.db
          .select()
          .from(coordinatorInput)
          .where(eq(coordinatorInput.id, 'input-archived-only'))
          .get()?.state,
      ).toBe('pending');
    } finally {
      s.dispose();
    }
  });
});
