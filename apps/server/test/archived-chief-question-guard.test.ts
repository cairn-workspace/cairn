import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, project, session } from '../src/db/schema.js';
import { createLocalApiApp } from '../src/routes/local-api.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import { ensureChief } from '../src/services/coordinator/service.js';
import {
  OAR_APPROVAL_REQUEST_PREFIX,
  OAR_APPROVAL_SESSION_PREFIX,
  OAR_QUESTION_SESSION_PREFIX,
} from '../src/services/oar/oar-card-markers.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function createWorld() {
  const s = bootServer();
  servers.push(s);
  const chiefRow = ensureChief(s.svc, s.team.id);
  const projectId = 'proj-archived-q';
  const threadId = 'chief-archived-q';
  const globalThreadId = 'chief-global-q';
  const now = Date.now();
  s.db.insert(project).values({ id: projectId, teamId: s.team.id, name: 'Archived Q' }).run();
  s.db
    .insert(chiefThread)
    .values([
      {
        id: threadId,
        chiefId: chiefRow.id,
        teamId: s.team.id,
        userId: s.user.id,
        projectId,
        sessionId: 'cs-proj',
        title: 'Project thread',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: globalThreadId,
        chiefId: chiefRow.id,
        teamId: s.team.id,
        userId: s.user.id,
        projectId: null,
        sessionId: 'cs-global',
        title: 'Global thread',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ])
    .run();
  const localApp = createLocalApiApp(
    {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      secretBox: s.secretBox,
      vapidKeys: null,
      user: s.user,
      team: s.team,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
    },
    { port: () => 48787, token: () => 'local-secret' },
  );
  return { s, localApp, projectId, threadId, globalThreadId };
}

function seedPending(s: TestServer, threadId: string, requestId: string, askedFor: string[] = []) {
  createOrGetQuestion(s.svc, {
    threadId,
    requestId,
    projectId: null,
    questions: [
      {
        header: 'Confirm',
        question: 'Proceed?',
        options: [{ label: 'Yes' }, { label: 'No' }],
        multiSelect: false,
      },
    ],
    askedFor,
  });
}

function statusOf(s: TestServer, requestId: string) {
  const row = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  return typeof row?.content === 'string'
    ? (JSON.parse(row.content) as { status?: string }).status
    : undefined;
}

function postLocalAnswer(localApp: ReturnType<typeof createLocalApiApp>, requestId: string) {
  return localApp.request(`http://127.0.0.1:48787/v1/questions/${requestId}/answer`, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:48787',
      authorization: 'Bearer local-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ answers: [{ header: 'Confirm', choices: ['Yes'] }] }),
  });
}

describe('archived project and thread guard for chief question endpoints', () => {
  test('archived project rejects /answer, /cancel, and /v1/questions/:id/answer with 409', async () => {
    const { s, localApp, projectId, threadId } = createWorld();
    seedPending(s, threadId, 'q-answer');
    seedPending(s, threadId, 'q-cancel');
    seedPending(s, threadId, 'q-local');

    expect((await req(s.app, 'POST', `/api/projects/${projectId}/archive`)).status).toBe(200);

    const a = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/q-answer/answer`,
      { answers: [{ header: 'Confirm', choices: ['Yes'] }] },
    );
    expect(a.status).toBe(409);
    expect(statusOf(s, 'q-answer')).toBe('pending');

    const c = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/q-cancel/cancel`,
    );
    expect(c.status).toBe(409);
    expect(statusOf(s, 'q-cancel')).toBe('pending');

    expect((await postLocalAnswer(localApp, 'q-local')).status).toBe(409);
    expect(statusOf(s, 'q-local')).toBe('pending');

    expect((await req(s.app, 'POST', `/api/projects/${projectId}/unarchive`)).status).toBe(200);
    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/q-answer/answer`,
          { answers: [{ header: 'Confirm', choices: ['Yes'] }] },
        )
      ).status,
    ).toBe(200);
    expect(statusOf(s, 'q-answer')).toBe('answered');
    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/q-cancel/cancel`,
        )
      ).status,
    ).toBe(200);
    expect(statusOf(s, 'q-cancel')).toBe('cancelled');
  });

  test('archived project blocks OAR approvalRef/questionRef cards without resuming worker', async () => {
    const { s, projectId, globalThreadId } = createWorld();
    expect((await req(s.app, 'POST', `/api/projects/${projectId}/archive`)).status).toBe(200);
    const now = Date.now();
    s.db
      .insert(session)
      .values([
        {
          id: 'sess-approval',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          projectId,
          status: 'waiting_approval',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-question',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          projectId,
          status: 'waiting_question',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    seedPending(s, globalThreadId, 'q-oar-approval', [
      `${OAR_APPROVAL_SESSION_PREFIX}sess-approval`,
      `${OAR_APPROVAL_REQUEST_PREFIX}req-1`,
    ]);
    seedPending(s, globalThreadId, 'q-oar-question', [
      `${OAR_QUESTION_SESSION_PREFIX}sess-question`,
    ]);

    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${globalThreadId}/questions/q-oar-approval/answer`,
          { answers: [{ header: 'Confirm', choices: ['Yes'] }] },
        )
      ).status,
    ).toBe(409);
    expect(statusOf(s, 'q-oar-approval')).toBe('pending');
    expect(s.db.select().from(session).where(eq(session.id, 'sess-approval')).get()?.status).toBe(
      'waiting_approval',
    );

    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${globalThreadId}/questions/q-oar-question/answer`,
          { answers: [{ header: 'Confirm', choices: ['Yes'] }] },
        )
      ).status,
    ).toBe(409);
    expect(statusOf(s, 'q-oar-question')).toBe('pending');
    expect(s.db.select().from(session).where(eq(session.id, 'sess-question')).get()?.status).toBe(
      'waiting_question',
    );

    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${globalThreadId}/questions/q-oar-question/cancel`,
        )
      ).status,
    ).toBe(409);
    expect(statusOf(s, 'q-oar-question')).toBe('pending');
  });

  test('archived chief thread rejects /answer, /cancel, and /v1/questions/:id/answer with 409', async () => {
    const { s, localApp, threadId } = createWorld();
    seedPending(s, threadId, 'q-t-answer');
    seedPending(s, threadId, 'q-t-cancel');
    seedPending(s, threadId, 'q-t-local');

    s.db
      .update(chiefThread)
      .set({ archivedAt: Date.now() })
      .where(eq(chiefThread.id, threadId))
      .run();

    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/q-t-answer/answer`,
          { answers: [{ header: 'Confirm', choices: ['Yes'] }] },
        )
      ).status,
    ).toBe(409);
    expect(statusOf(s, 'q-t-answer')).toBe('pending');

    expect(
      (
        await req(
          s.app,
          'POST',
          `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/q-t-cancel/cancel`,
        )
      ).status,
    ).toBe(409);
    expect(statusOf(s, 'q-t-cancel')).toBe('pending');

    expect((await postLocalAnswer(localApp, 'q-t-local')).status).toBe(409);
    expect(statusOf(s, 'q-t-local')).toBe('pending');
  });
});
