import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AppContext } from '../src/context.js';
import { chiefMessage, machine as machineTable, notification, project } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { buildWorkerHelperInstructions } from '../src/services/oar/hierarchical-workers.js';
import { WORKER_HAND_BACK_INSTRUCTIONS } from '../src/services/oar/worker-hand-back.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const hookFaults = vi.hoisted(() => ({ question: false, lifecycle: false }));

vi.mock('../src/services/oar/oar-control-plane-hooks.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/oar/oar-control-plane-hooks.js')>();
  return {
    ...actual,
    forwardOarQuestion: (...args: Parameters<typeof actual.forwardOarQuestion>) => {
      if (hookFaults.question) throw new Error('forced forwardOarQuestion failure');
      return actual.forwardOarQuestion(...args);
    },
    routeOarLifecycleOutcome: (...args: Parameters<typeof actual.routeOarLifecycleOutcome>) => {
      if (hookFaults.lifecycle) throw new Error('forced routeOarLifecycleOutcome failure');
      return actual.routeOarLifecycleOutcome(...args);
    },
  };
});

beforeEach(() => {
  hookFaults.question = false;
  hookFaults.lifecycle = false;
});

const OWNER_TOKEN = 'owner-token-oar-t31-live-hooks';
const SECRET = ['sk', 'test', '4f9a2c1b8d7e6f5a4b3c2d1e'].join('-');
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const QUESTIONS = [{ header: 'Scope', question: 'Which branch should this run on?', options: [] }];

interface CapturedWarning {
  obj: Record<string, unknown>;
  msg: string | undefined;
}

function captureLogger(): {
  logger: AppContext['logger'];
  warnings: CapturedWarning[];
} {
  const warnings: CapturedWarning[] = [];
  const logger = {
    warn: (obj: Record<string, unknown>, msg?: string) => {
      warnings.push({ obj, msg });
    },
    info: () => {},
    debug: () => {},
    error: () => {},
    trace: () => {},
    fatal: () => {},
    child: () => logger,
  };
  return { logger: logger as unknown as AppContext['logger'], warnings };
}

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function createSession(s: TestServer, token: string, machineId: string) {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    session: { id: string; status: string; runEpoch: number };
  };
  return body.session;
}

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  records: Array<Record<string, unknown>>,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch: 1, records }),
  });
}

describe('OAR T3.1 live control-plane hooks', () => {
  test('a host-tool question reaches the owner thread and Needs You inbox exactly once and resolves on owner answer', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 't31-question' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        requestId: 'oar-live-q-1',
        questions: QUESTIONS,
      }),
    });

    let cards: Array<typeof chiefMessage.$inferSelect> = [];
    for (let i = 0; i < 40; i += 1) {
      cards = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'oar-live-q-1')).all();
      if (cards.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(cards).toHaveLength(1);
    const card = askQuestionContentOf(cards[0]?.content);
    expect(card?.status).toBe('pending');
    expect(card?.questions).toEqual(QUESTIONS);
    expect(card?.answeredBy).toBeUndefined();

    const notices = s.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, cards[0]?.threadId ?? ''))
      .all();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.type).toBe('chief_message');
    expect(notices[0]?.readAt).toBeNull();

    const answer = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cards[0]?.threadId}/questions/oar-live-q-1/answer`,
      {
        method: 'POST',
        headers: { ...ownerHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          answers: [{ header: QUESTIONS[0]!.header, text: 'staging' }],
        }),
      },
    );
    expect(answer.status).toBe(200);
    const resolved = await pending;
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({ requestId: 'oar-live-q-1' });
  });

  test.each(['completed', 'failed'] as const)(
    'a terminal %s status routes a presence-aware notification for the session',
    async (terminalStatus) => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      const machineId = insertMachine(s, { name: `t31-${terminalStatus}` });
      const token = machineToken(s, machineId);
      const session = await createSession(s, token, machineId);

      const response = await s.app.request(`/api/machine/oar/sessions/${session.id}/status`, {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({
          sessionId: session.id,
          runEpoch: session.runEpoch,
          status: terminalStatus,
        }),
      });
      expect(response.status).toBe(200);

      const notices = s.db
        .select()
        .from(notification)
        .where(eq(notification.entityId, session.id))
        .all();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        type: terminalStatus === 'completed' ? 'todo_done' : 'todo_failed',
        readAt: null,
        // Completion/failure are silent outcomes: recorded in the inbox, never a desktop wake.
        deliveryStatus: 'none',
      });

      const repeat = await s.app.request(`/api/machine/oar/sessions/${session.id}/status`, {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({
          sessionId: session.id,
          runEpoch: session.runEpoch,
          status: terminalStatus,
        }),
      });
      expect(repeat.status).toBe(409);
      expect(await repeat.json()).toMatchObject({ code: 'session_closed' });
      expect(
        s.db.select().from(notification).where(eq(notification.entityId, session.id)).all(),
      ).toHaveLength(1);
    },
  );

  test('a worker dispatch with a projectId attaches append-only project instructions', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 't31-project' });
    machineToken(s, machineId);
    s.db
      .insert(project)
      .values({
        id: 'proj-t31-live',
        name: 'Live Hooks',
        teamId: s.team.id,
        instructions: 'Always run the focused test before committing.',
      })
      .run();
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const response = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          machineId,
          prompt: 'Implement the slice',
          cwd: '/tmp/project',
          clientMessageId: 't31-client-1',
          projectId: 'proj-t31-live',
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { workerSessionId: string };

      expect(events).toHaveLength(1);
      const event = events[0] as Record<string, unknown>;
      expect(event).toMatchObject({
        type: 'oar.worker',
        sessionId: body.workerSessionId,
        prompt: 'Implement the slice',
      });
      expect(String(event.appendSystemPrompt)).toContain(
        'Always run the focused test before committing.',
      );
      expect(event).not.toHaveProperty('systemPrompt');
      expect(event).not.toHaveProperty('systemPromptReplacement');
    } finally {
      release();
    }
  });

  test('a worker dispatch without a projectId sends no project append instructions (only default helper rubric)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 't31-no-project' });
    machineToken(s, machineId);
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const response = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ machineId, prompt: 'Implement', cwd: '/tmp/project' }),
      });
      expect(response.status).toBe(200);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        helperPolicy: 'inherit',
        appendSystemPrompt: `${buildWorkerHelperInstructions('inherit')}\n\n${WORKER_HAND_BACK_INSTRUCTIONS}`,
      });
    } finally {
      release();
    }
  });

  test('secret-like tokens in a question payload never reach the owner card or Needs You inbox', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 't31-question-secret' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        requestId: 'oar-live-secret-q',
        questions: [
          {
            header: 'Credentials',
            question: `Run the probe with ${SECRET} before answering`,
            options: [],
          },
        ],
      }),
    });

    let cards: Array<typeof chiefMessage.$inferSelect> = [];
    for (let i = 0; i < 40; i += 1) {
      cards = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, 'oar-live-secret-q'))
        .all();
      if (cards.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(cards).toHaveLength(1);
    expect(cards[0]?.content).not.toContain(SECRET);
    expect(cards[0]?.content).toContain('[REDACTED]');

    const notices = s.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, cards[0]?.threadId ?? ''))
      .all();
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).not.toContain(SECRET);

    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${cards[0]?.threadId}/questions/oar-live-secret-q/cancel`,
      { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({}) },
    );
    expect((await pending).status).toBe(200);
  });

  test('appending a question stream record commits cleanly without side-effect forwarding', async () => {
    const { logger, warnings } = captureLogger();
    const s = bootServer({ authToken: OWNER_TOKEN, logger });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 't31-append-fault' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    hookFaults.question = true;

    const response = await appendRecords(s, token, session.id, [
      {
        oarSeq: 0,
        at: 1,
        kind: 'question',
        payload: {
          requestId: 'oar-live-fault-q',
          kind: 'ask_user',
          questions: QUESTIONS,
        },
      },
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 1 });

    const read = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker&afterSeq=0&limit=10`,
      { headers: ownerHeaders() },
    );
    expect(read.status).toBe(200);
    const records = (await read.json()) as {
      records: Array<{ payload: { requestId: string } }>;
    };
    expect(records.records).toHaveLength(1);
    expect(records.records[0]?.payload.requestId).toBe('oar-live-fault-q');
    expect(warnings).toHaveLength(0);
  });

  test.each(['completed', 'failed'] as const)(
    'a throwing routeOarLifecycleOutcome cannot turn a committed %s status into HTTP 500',
    async (terminalStatus) => {
      const { logger, warnings } = captureLogger();
      const s = bootServer({ authToken: OWNER_TOKEN, logger });
      disposables.push(() => s.dispose());
      const machineId = insertMachine(s, { name: `t31-status-fault-${terminalStatus}` });
      const token = machineToken(s, machineId);
      const session = await createSession(s, token, machineId);
      hookFaults.lifecycle = true;

      const response = await s.app.request(`/api/machine/oar/sessions/${session.id}/status`, {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({
          sessionId: session.id,
          runEpoch: session.runEpoch,
          status: terminalStatus,
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { session: { status: string } };
      expect(body.session.status).toBe(terminalStatus);

      const persisted = await s.app.request(`/api/oar/sessions/${session.id}`, {
        headers: ownerHeaders(),
      });
      expect(persisted.status).toBe(200);
      const persistedBody = (await persisted.json()) as { session: { status: string } };
      expect(persistedBody.session.status).toBe(terminalStatus);

      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.msg).toBe('OAR lifecycle route failed after status committed');
      expect(warnings[0]?.obj).toMatchObject({
        component: 'oar-control-plane',
        event: 'lifecycle_route_failed',
        sessionId: session.id,
        status: terminalStatus,
      });
      expect(warnings[0]?.obj.err).toBeInstanceOf(Error);
    },
  );
});
