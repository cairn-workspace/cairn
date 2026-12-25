import { approvalOption } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, project, session, todo } from '../src/db/schema.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { oarApprovalCardId } from '../src/services/oar/oar-control-plane-hooks.js';
import { localeOfTeam } from '../src/services/system/user-locale.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-approval-cancel';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

function sessionRow(s: TestServer, sessionId: string) {
  return s.db.select().from(session).where(eq(session.id, sessionId)).get();
}

async function createWorkerSession(
  s: TestServer,
  token: string,
  machineId: string,
  projectId?: string,
) {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      runtimeSessionId: `codex-${machineId}`,
      ...(projectId !== undefined ? { projectId } : {}),
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { session: { id: string } };
  if (projectId !== undefined) {
    s.db.update(session).set({ projectId }).where(eq(session.id, body.session.id)).run();
  }
  return body.session;
}

async function waitForApprovalCard(
  s: TestServer,
  sessionId: string,
  requestId: string,
): Promise<typeof chiefMessage.$inferSelect> {
  const cardId = oarApprovalCardId(sessionId, requestId);
  for (let i = 0; i < 60; i += 1) {
    const row = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
    if (row !== undefined && sessionRow(s, sessionId)?.status === 'waiting_approval') {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for approval card ${cardId}`);
}

describe('OAR approval card cancel route', () => {
  test('cancelling an OAR approval card settles it as refusal and unblocks the blocked worker', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'approval-cancel-runner' });
    const token = machineToken(s, machineId);
    const projectId = 'proj-approval-cancel';
    s.db
      .insert(project)
      .values({ id: projectId, teamId: s.team.id, name: 'Approval Cancel' })
      .run();
    const worker = await createWorkerSession(s, token, machineId, projectId);

    const todoResponse = await s.app.request(`/api/projects/${projectId}/todos`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        title: 'Run production migration',
        spec: 'Exercise OAR approval card cancel refusal',
      }),
    });
    expect(todoResponse.status).toBe(201);
    const { id: todoId } = (await todoResponse.json()) as { id: string };
    s.db
      .update(todo)
      .set({ latestBuildId: worker.id, phase: 'building' })
      .where(eq(todo.id, todoId))
      .run();

    const pendingApproval = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: worker.id,
        runEpoch: 1,
        requestId: 'req-cancel-1',
        type: 'exec_command',
        text: 'Drop temporary staging tables?',
      }),
    });

    const cardRow = await waitForApprovalCard(s, worker.id, 'req-cancel-1');
    expect(sessionRow(s, worker.id)?.status).toBe('waiting_approval');

    const cancelResponse = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cardRow.threadId}/questions/${cardRow.id}/cancel`,
      {
        method: 'POST',
        headers: ownerHeaders(),
      },
    );
    expect(cancelResponse.status).toBe(200);
    expect(await cancelResponse.json()).toEqual({ ok: true });

    const settledRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, cardRow.id))
      .get();
    const settledCard = askQuestionContentOf(settledRow?.content);
    expect(settledCard).toMatchObject({
      status: 'answered',
      answeredBy: 'person',
      answers: [
        {
          header: 'Sensitive approval',
          choices: [approvalOption(localeOfTeam(s.db), 'refuse').label],
        },
      ],
    });

    const approvalResponse = await pendingApproval;
    expect(approvalResponse.status).toBe(200);
    expect(await approvalResponse.json()).toEqual({
      requestId: 'req-cancel-1',
      approved: false,
    });
    expect(sessionRow(s, worker.id)?.status).toBe('active');
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase).toBe('building');

    // A second cancel on the already-settled approval card returns 409.
    const repeatCancel = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cardRow.threadId}/questions/${cardRow.id}/cancel`,
      {
        method: 'POST',
        headers: ownerHeaders(),
      },
    );
    expect(repeatCancel.status).toBe(409);
  });

  test('cancelling an OAR approval card for an archived project returns 409 without resuming the worker', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'approval-cancel-archived' });
    const token = machineToken(s, machineId);
    const projectId = 'proj-archived-approval-cancel';
    s.db
      .insert(project)
      .values({ id: projectId, teamId: s.team.id, name: 'Archived Approval' })
      .run();
    const archiveResponse = await s.app.request(`/api/projects/${projectId}/archive`, {
      method: 'POST',
      headers: ownerHeaders(),
    });
    expect(archiveResponse.status).toBe(200);

    const worker = await createWorkerSession(s, token, machineId, projectId);
    const pendingApproval = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: worker.id,
        runEpoch: 1,
        requestId: 'req-cancel-archived',
        text: 'Deploy release artifact?',
      }),
    });

    const cardRow = await waitForApprovalCard(s, worker.id, 'req-cancel-archived');

    const cancelResponse = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cardRow.threadId}/questions/${cardRow.id}/cancel`,
      {
        method: 'POST',
        headers: ownerHeaders(),
      },
    );
    expect(cancelResponse.status).toBe(409);
    const stillPending = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardRow.id)).get()?.content,
    );
    expect(stillPending?.status).toBe('pending');
    expect(sessionRow(s, worker.id)?.status).toBe('waiting_approval');

    // Cleanly stop session so the pending approval promise settles before server disposal.
    s.db
      .update(session)
      .set({ status: 'interrupted', updatedAt: Date.now() })
      .where(eq(session.id, worker.id))
      .run();
    expect((await pendingApproval).status).toBe(409);
  });
});
