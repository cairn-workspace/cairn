import { CHIEF_TURN_ERROR_KIND, newChiefThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  attachment,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  project,
  provider,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { sweepCoordinatorQuotaRetries } from '../src/services/coordinator/coordinator-quota-resume.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { QUOTA_PROBE_BASE_MS } from '../src/services/providers/quota-wait.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-coordinator-outage';
const QUOTA_ERROR = 'Your credit balance is too low to access the API.';

function headers(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function seedProvider(s: TestServer, providerId: string, modelId: string): void {
  const now = nowMs();
  s.db
    .insert(provider)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId,
      label: providerId,
      baseUrl: `https://${providerId}.example.test/v1`,
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: [{ id: modelId, name: modelId }],
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

interface Stack {
  s: TestServer;
  threadId: string;
  ownerMessageId: string;
  coordinatorReplyId: string;
  mToken: string;
  sessionId: string;
  todoId: string;
}

function bootStack(): Stack {
  const s = bootServer({ authToken: OWNER_TOKEN });
  onTestFinished(() => s.dispose());
  seedProvider(s, 'relay-a', 'model-a');
  seedProvider(s, 'relay-b', 'model-b');
  seedRoute(s, 'coordinator', { provider: 'relay-a', modelId: 'model-a' });
  writeTopModels(s.db, s.team.id, [
    { provider: 'relay-a', modelId: 'model-a', thinkingLevel: null },
    { provider: 'relay-b', modelId: 'model-b', thinkingLevel: null },
  ]);
  const machineId = insertMachine(s, { name: 'runner-outage' });
  const mToken = `machine-token-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(mToken) })
    .where(eq(machine.id, machineId))
    .run();
  const projectId = newUuidv7();
  s.db.insert(project).values({ id: projectId, name: 'proj-outage', teamId: s.team.id }).run();
  const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
  const threadId = newChiefThreadId(newUuidv7());
  const t0 = nowMs() - 60_000;
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: 'Outage thread',
      createdAt: t0,
      updatedAt: t0,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: t0,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  const ownerMessageId = 'owner-msg-1';
  s.db
    .insert(chiefMessage)
    .values({
      id: ownerMessageId,
      threadId,
      role: 'user',
      content: '把登录页修好',
      projectId,
      createdAt: t0,
    })
    .run();
  s.db
    .insert(coordinatorInput)
    .values({
      id: 'turn-1',
      threadId,
      stepId: 'turn-1',
      kind: 'initial',
      content: '把登录页修好',
      ownerMessageIds: [ownerMessageId],
      state: 'consumed',
      entryId: 'entry-turn-1',
      createdAt: t0 + 1,
    })
    .run();
  const coordinatorReplyId = 'chief-msg-turn-1';
  s.db
    .insert(chiefMessage)
    .values({
      id: coordinatorReplyId,
      threadId,
      role: 'assistant',
      content: '已派发登录页任务。',
      projectId,
      createdAt: t0 + 2,
    })
    .run();
  const sessionId = newRecordId();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
      parentChiefThreadId: threadId,
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: t0 + 3,
      updatedAt: t0 + 3,
    })
    .run();
  const todoId = newRecordId();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: '修登录页',
      phase: 'building',
      phaseAt: t0 + 3,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
  return { s, threadId, ownerMessageId, coordinatorReplyId, mToken, sessionId, todoId };
}

function workerAttaches(stack: Stack, fileName: string, mimeType: string): string {
  const id = `oar-${newRecordId()}`;
  stack.s.db
    .insert(attachment)
    .values({
      id,
      teamId: stack.s.team.id,
      createdBy: `oar-session:${stack.sessionId}`,
      fileName,
      mimeType,
      sizeBytes: 10,
      storageKey: `${stack.s.team.id}/${id}`,
      grantId: `grant-${id}`,
      scope: 'deliverable',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return id;
}

function wakeContent(todoId: string, title: string): string {
  return `[wake:settle] provenance=watch:${todoId}\n任务 [${title}](todo:${todoId}) status=completed。Worker 已交付 report.html。`;
}

function failTurn(stack: Stack, turnId: string, content: string, ownerMessageIds: string[] = []) {
  const at = nowMs();
  stack.s.db
    .insert(coordinatorInput)
    .values({
      id: turnId,
      threadId: stack.threadId,
      stepId: turnId,
      kind: 'initial',
      content,
      ownerMessageIds,
      state: 'consumed',
      entryId: `entry-${turnId}`,
      createdAt: at,
    })
    .run();
  stack.s.db
    .insert(chiefMessage)
    .values({
      id: `chief-err-${turnId}`,
      threadId: stack.threadId,
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_TURN_ERROR_KIND,
        message: QUOTA_ERROR,
        providerId: 'prov-relay-a',
        provider: 'relay-a',
        model: 'model-a',
      }),
      createdAt: at + 1,
    })
    .run();
}

async function workerAsks(
  stack: Stack,
  requestId: string,
): Promise<{ toolCall: Promise<Response> }> {
  const pending = Promise.resolve(
    stack.s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: headers(stack.mToken),
      body: JSON.stringify({
        sessionId: stack.sessionId,
        runEpoch: 1,
        requestId,
        questions: [
          { header: '方案', question: '用哪个方案？', options: [{ label: 'A' }, { label: 'B' }] },
        ],
      }),
    }),
  );
  for (let i = 0; i < 80; i += 1) {
    if (stack.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return { toolCall: pending };
}

async function owner(stack: Stack, method: string, path: string, body?: unknown) {
  return stack.s.app.request(path, {
    method,
    headers: headers(OWNER_TOKEN),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function conversationIds(stack: Stack): Promise<string[]> {
  const res = await owner(stack, 'GET', `/api/conversations/${stack.threadId}/messages?limit=200`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { messages: Array<{ id: string }> };
  return body.messages.map((m) => m.id);
}

function queuedTurns(stack: Stack) {
  return stack.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, stack.threadId))
    .all()
    .filter((row) => row.state === 'pending');
}

describe('worker output survives a Coordinator quota outage', () => {
  test('a quota-reset retry keeps every file, report and card a worker sent, and reruns the failed turn', async () => {
    const stack = bootStack();
    const image = workerAttaches(stack, 'before-after.png', 'image/png');
    const report = workerAttaches(stack, 'acceptance-report.html', 'text/html');
    const asked = await workerAsks(stack, 'ask-worker-1');
    const answer = await owner(
      stack,
      'POST',
      `/api/teams/${stack.s.team.id}/chief/threads/${stack.threadId}/questions/ask-worker-1/answer`,
      { answers: [{ header: '方案', choices: ['A'] }] },
    );
    expect(answer.status).toBe(200);
    expect(((await (await asked.toolCall).json()) as { answer?: string }).answer).toContain('A');
    const wake = wakeContent(stack.todoId, '修登录页');
    failTurn(stack, 'turn-wake', wake);

    sweepCoordinatorQuotaRetries(stack.s.svc, nowMs() + QUOTA_PROBE_BASE_MS + 1);

    const ids = await conversationIds(stack);
    expect(ids).toEqual(
      expect.arrayContaining([
        stack.ownerMessageId,
        stack.coordinatorReplyId,
        `worker-attach-${image}`,
        `worker-attach-${report}`,
        'ask-worker-1',
      ]),
    );
    expect(ids).not.toContain('chief-err-turn-wake');
    expect(queuedTurns(stack).map((row) => row.content)).toEqual([wake]);
  });

  test('a worker question asked during the outage is answerable, and switching model reruns without losing it', async () => {
    const stack = bootStack();
    const wake = wakeContent(stack.todoId, '修登录页');
    failTurn(stack, 'turn-wake', wake);
    const image = workerAttaches(stack, 'before-after.png', 'image/png');
    const report = workerAttaches(stack, 'acceptance-report.html', 'text/html');
    const asked = await workerAsks(stack, 'ask-worker-2');

    const choices = await owner(
      stack,
      'GET',
      `/api/teams/${stack.s.team.id}/chief/threads/${stack.threadId}/model-choices`,
    );
    expect(((await choices.json()) as { models: Array<{ provider: string }> }).models).toEqual([
      expect.objectContaining({ provider: 'relay-b' }),
    ]);

    const answer = await owner(
      stack,
      'POST',
      `/api/teams/${stack.s.team.id}/chief/threads/${stack.threadId}/questions/ask-worker-2/answer`,
      { answers: [{ header: '方案', choices: ['B'] }] },
    );
    expect(answer.status).toBe(200);
    expect(((await (await asked.toolCall).json()) as { answer?: string }).answer).toContain('B');

    const pick = await owner(
      stack,
      'POST',
      `/api/teams/${stack.s.team.id}/chief/threads/${stack.threadId}/model`,
      { provider: 'relay-b', modelId: 'model-b', thinkingLevel: null },
    );
    expect({ status: pick.status, body: await pick.json() }).toEqual({
      status: 202,
      body: { mode: 'rerun' },
    });

    const ids = await conversationIds(stack);
    expect(ids).toEqual(
      expect.arrayContaining([
        stack.coordinatorReplyId,
        `worker-attach-${image}`,
        `worker-attach-${report}`,
        'ask-worker-2',
      ]),
    );
    expect(queuedTurns(stack).map((row) => row.content)).toEqual([wake]);
  });

  test('turns that failed while the Coordinator was out reach it once when the owner retries', async () => {
    const stack = bootStack();
    const wakeA = wakeContent(stack.todoId, '修登录页');
    failTurn(stack, 'turn-wake-a', wakeA);
    stack.s.db
      .insert(chiefMessage)
      .values({
        id: 'owner-msg-2',
        threadId: stack.threadId,
        role: 'user',
        content: '进度怎么样',
        createdAt: nowMs(),
      })
      .run();
    failTurn(stack, 'turn-owner-2', '进度怎么样', ['owner-msg-2']);
    const wakeB = wakeContent('todo-readme', '改 README');
    failTurn(stack, 'turn-wake-b', wakeB);
    const retryPath = `/api/teams/${stack.s.team.id}/chief/threads/${stack.threadId}/retry`;

    expect((await owner(stack, 'POST', retryPath)).status).toBe(200);

    const queued = queuedTurns(stack).sort((a, b) => a.createdAt - b.createdAt);
    expect(queued.map((row) => row.ownerMessageIds)).toEqual([[], ['owner-msg-2']]);
    const [folded, ownerTurn] = queued;
    expect(ownerTurn?.content).toBe('进度怎么样');
    expect(folded?.content.split(`todo:${stack.todoId})`)).toHaveLength(2);
    expect(folded?.content.split('todo:todo-readme)')).toHaveLength(2);
    expect(await conversationIds(stack)).toEqual(
      expect.arrayContaining([stack.ownerMessageId, stack.coordinatorReplyId, 'owner-msg-2']),
    );
    expect((await owner(stack, 'POST', retryPath)).status).toBe(409);
  });
});
