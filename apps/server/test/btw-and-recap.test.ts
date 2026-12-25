import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  build as buildTable,
  chiefMessage,
  chiefThread,
  machine as machineTable,
  message as messageTable,
  oarSessionFollowup,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { resolvePendingWorkerControl } from '../src/routes/oar-streams/shared.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer } from './helpers.js';

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0).length;
}

function seedMachineAndProject(s: ReturnType<typeof bootServer>, machineId: string) {
  const now = nowMs();
  const projectId = newRecordId();
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 'cairn',
    })
    .run();
  s.db
    .insert(machineTable)
    .values({
      id: machineId,
      teamId: s.team.id,
      name: 'Mac mini',
      kind: 'local',
      online: true,
      lastSeenAt: now,
    })
    .run();
  return { projectId, machineId };
}

describe('/btw ephemeral zero-tool side-questions and DB-backed single-thread Recap', () => {
  test('POST /api/oar/sessions/:id/btw uses native sideQuestion on supported live runtime without mutating transcript or queueing turns', async () => {
    const capturedControls: unknown[] = [];
    const s = bootServer({});
    const { machineId } = seedMachineAndProject(s, 'machine-btw-native');
    const store = oarStreamStoreOf(s.ctx);

    vi.spyOn(s.ctx.machineHub, 'isConnected').mockReturnValue(true);
    vi.spyOn(s.ctx.machineHub, 'sendToMachine').mockImplementation((_id, event) => {
      capturedControls.push(event);
      if (event.type === 'oar.worker.control' && event.payload.action === 'sideQuestion') {
        queueMicrotask(() => {
          resolvePendingWorkerControl({
            requestId: event.requestId,
            runEpoch: event.runEpoch,
            ok: true,
            result: {
              kind: 'ok',
              answer: 'The OAuth callback parser lives in apps/server/src/routes/auth.ts.',
              usage: { inputTokens: 1200, outputTokens: 24, cacheReadTokens: 1150 },
            },
          });
        });
        return true;
      }
      return false;
    });

    const sess = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      runtimeSessionId: '11111111-2222-3333-4444-555555555555',
      machineId,
    });
    s.db.update(sessionTable).set({ status: 'active' }).where(eq(sessionTable.id, sess.id)).run();
    await store.append({
      sessionId: sess.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: nowMs() - 5000,
          kind: 'user',
          payload: { text: 'Fix OAuth redirect loop' },
        },
        {
          oarSeq: 1,
          at: nowMs() - 2000,
          kind: 'assistant',
          payload: { text: 'Investigating callback state validation in routes/auth.ts.' },
        },
      ],
    });
    const beforeRecords = store.readAll(sess.id);

    const res = await s.app.request(`/api/oar/sessions/${sess.id}/btw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Which file handles the OAuth callback?' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      mode: 'native',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
      answer: 'The OAuth callback parser lives in apps/server/src/routes/auth.ts.',
    });

    // Main session transcript & queued follow-ups must remain completely untouched.
    expect(store.readAll(sess.id)).toHaveLength(beforeRecords.length);
    const followups = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, sess.id))
      .all();
    expect(followups).toHaveLength(0);
    // Only sideQuestion control was sent; never oar.worker.input or dispatch.
    expect(capturedControls).toHaveLength(1);
    expect((capturedControls[0] as { type: string }).type).toBe('oar.worker.control');
  });

  test('POST /api/oar/sessions/:id/btw falls back to cache-safe isolated read-only call when runtime lacks native sideQuestion without mutating transcript or waking worker', async () => {
    const isolatedCalls: Array<{
      question: string;
      transcript: string;
      toolsDisabled: boolean;
    }> = [];
    const s = bootServer({
      btwIsolatedAnswer: async (req) => {
        isolatedCalls.push({
          question: req.question,
          transcript: req.transcript,
          toolsDisabled: req.toolsDisabled,
        });
        return {
          answer: 'Yes, the release notes script reads merged PR titles from git log.',
        };
      },
    });
    const { machineId } = seedMachineAndProject(s, 'machine-codex-1');
    const sendSpy = vi.spyOn(s.ctx.machineHub, 'sendToMachine');
    const store = oarStreamStoreOf(s.ctx);
    const sess = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      runtimeSessionId: 'codex-thread-99',
      machineId,
    });
    s.db.update(sessionTable).set({ status: 'active' }).where(eq(sessionTable.id, sess.id)).run();
    await store.append({
      sessionId: sess.id,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: nowMs() - 4000, kind: 'user', payload: { text: 'Draft release notes' } },
        {
          oarSeq: 1,
          at: nowMs() - 1000,
          kind: 'assistant',
          payload: { text: 'Reading merged PR titles via git log to build the draft.' },
        },
      ],
    });
    const beforeSeq = store.readAll(sess.id).length;

    const res = await s.app.request(`/api/oar/sessions/${sess.id}/btw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Does it inspect git log?' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      mode: 'isolated_read_only',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
      answer: 'Yes, the release notes script reads merged PR titles from git log.',
    });

    expect(isolatedCalls).toHaveLength(1);
    expect(isolatedCalls[0]?.toolsDisabled).toBe(true);
    expect(isolatedCalls[0]?.transcript).toContain('Draft release notes');
    // Never sends any worker input, control, or wake to the runner!
    expect(sendSpy).not.toHaveBeenCalled();
    expect(store.readAll(sess.id)).toHaveLength(beforeSeq);
    expect(
      s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.sessionId, sess.id)).all(),
    ).toHaveLength(0);
  });

  test('POST /api/teams/:id/chief/threads/:tid/btw answers via isolated read-only fallback without mutating chief_message', async () => {
    const s = bootServer({
      btwIsolatedAnswer: async (req) => ({
        answer: `Read-only answer for: ${req.question}`,
      }),
    });
    const threadId = newRecordId();
    const now = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: newRecordId(),
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Coordinator',
        sessionId: newRecordId(),
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const msgId = newRecordId();
    s.db
      .insert(chiefMessage)
      .values({
        id: msgId,
        threadId,
        role: 'user',
        content: 'Track the quarterly rollout across staging.',
        createdAt: now,
      })
      .run();
    const beforeCount = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all().length;

    const res = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${threadId}/btw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Which environment are we rolling out to?' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      mode: 'isolated_read_only',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
    });
    const afterCount = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all().length;
    expect(afterCount).toBe(beforeCount);
  });

  test('GET /api/todos/:id/recap builds and caches a <=40-word recap on an idle-evicted/disposed OAR thread with zero Worker wake', async () => {
    const s = bootServer({});
    const { projectId, machineId } = seedMachineAndProject(s, 'machine-sleep-1');
    const sendSpy = vi.spyOn(s.ctx.machineHub, 'sendToMachine');
    const store = oarStreamStoreOf(s.ctx);
    const todoId = newRecordId();
    const sess = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      runtimeSessionId: 'evicted-session-uuid',
      machineId,
    });
    await store.append({
      sessionId: sess.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: nowMs() - 120_000,
          kind: 'user',
          payload: { text: 'Fix OAuth redirect parameter loss after sign-in callback.' },
        },
        {
          oarSeq: 1,
          at: nowMs() - 70_000,
          kind: 'assistant',
          payload: {
            text: 'Fixed the returnTo query preservation in auth.ts and verified all login tests pass. Ready for your review before merging.',
          },
        },
      ],
    });
    s.db
      .update(sessionTable)
      .set({ status: 'disposed', closedAt: nowMs() - 60_000 })
      .where(eq(sessionTable.id, sess.id))
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Fix OAuth login redirect',
        spec: 'Preserve returnTo query across OAuth callback.',
        phase: 'needs_input',
        phaseAt: nowMs() - 60_000,
        seqNum: 42,
        orderIndex: 1,
        latestBuildId: sess.id,
        lastRunAt: nowMs() - 60_000,
        hasChanges: true,
        hasPlan: false,
        v: 1,
      })
      .run();

    const firstRes = await s.app.request(`/api/todos/${todoId}/recap`);
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as {
      todoId: string;
      sleeping: boolean;
      sessionStatus: string | null;
      phase: string;
      summary: string;
      goal: string;
      state: string;
      nextStep: string;
      wordCount: number;
      source: string;
      cached: boolean;
    };
    expect(first.todoId).toBe(todoId);
    expect(first.sleeping).toBe(true);
    expect(first.sessionStatus).toBe('disposed');
    expect(first.source).toBe('oar_records');
    expect(first.cached).toBe(false);
    expect(first.summary.length).toBeGreaterThan(10);
    expect(first.wordCount).toBeLessThanOrEqual(40);
    expect(countWords(first.summary)).toBeLessThanOrEqual(40);
    expect(sendSpy).not.toHaveBeenCalled();

    // Second request hits cheap DB-fingerprinted cache without waking any worker.
    const secondRes = await s.app.request(`/api/todos/${todoId}/recap`);
    expect(secondRes.status).toBe(200);
    const second = (await secondRes.json()) as typeof first;
    expect(second.cached).toBe(true);
    expect(second.summary).toBe(first.summary);
    expect(sendSpy).not.toHaveBeenCalled();

    // Updating todo status/version invalidates cache automatically without waking any worker.
    s.db
      .update(todoTable)
      .set({ phase: 'done', v: 2, phaseAt: nowMs() - 5_000 })
      .where(eq(todoTable.id, todoId))
      .run();
    const thirdRes = await s.app.request(`/api/todos/${todoId}/recap`);
    expect(thirdRes.status).toBe(200);
    const third = (await thirdRes.json()) as typeof first;
    expect(third.cached).toBe(false);
    expect(third.phase).toBe('done');
    expect(third.wordCount).toBeLessThanOrEqual(40);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  test('GET /api/todos/:id/recap also works purely from legacy DB messages table when no OAR session exists', async () => {
    const s = bootServer({});
    const { projectId } = seedMachineAndProject(s, 'machine-legacy-1');
    const sendSpy = vi.spyOn(s.ctx.machineHub, 'sendToMachine');
    const todoId = newRecordId();
    const buildId = newRecordId();
    const now = nowMs();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Audit billing webhook retries',
        spec: 'Ensure idempotency keys guard duplicate webhook retries.',
        phase: 'done',
        phaseAt: now - 30_000,
        seqNum: 43,
        orderIndex: 2,
        latestBuildId: buildId,
        lastRunAt: now - 30_000,
        hasChanges: false,
        hasPlan: false,
        v: 1,
      })
      .run();
    s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        createdAt: now - 60_000,
      })
      .run();
    s.db
      .insert(messageTable)
      .values([
        {
          id: newRecordId(),
          conversationId: buildId,
          role: 'user',
          content: 'Check if Stripe webhook retries are idempotent.',
          createdAt: now - 55_000,
        },
        {
          id: newRecordId(),
          conversationId: buildId,
          role: 'assistant',
          content: 'Verified idempotency key lookup in webhook handler and added regression test.',
          createdAt: now - 35_000,
        },
      ])
      .run();

    const res = await s.app.request(`/api/todos/${todoId}/recap`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sleeping: boolean;
      source: string;
      summary: string;
      wordCount: number;
    };
    expect(body.sleeping).toBe(true);
    expect(body.source).toBe('db_messages');
    expect(body.wordCount).toBeLessThanOrEqual(40);
    expect(body.summary.length).toBeGreaterThan(10);
    expect(sendSpy).not.toHaveBeenCalled();

    // POST /api/todos/:id/btw also answers read-only without mutating legacy message rows or waking any worker.
    const btwRes = await s.app.request(`/api/todos/${todoId}/btw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Was a regression test added?' }),
    });
    expect(btwRes.status).toBe(200);
    const btwBody = (await btwRes.json()) as {
      mode: string;
      cacheSafe: boolean;
      toolsDisabled: boolean;
      persisted: boolean;
    };
    expect(btwBody).toMatchObject({
      mode: 'isolated_read_only',
      cacheSafe: true,
      toolsDisabled: true,
      persisted: false,
    });
    expect(
      s.db.select().from(messageTable).where(eq(messageTable.conversationId, buildId)).all(),
    ).toHaveLength(2);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});
