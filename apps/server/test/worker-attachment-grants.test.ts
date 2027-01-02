import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ASK_USER_QUESTION_KIND,
  oarSessionCreator,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  project,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { askQuestionContentOf } from '../src/runtime/coordinator/coordinator-question-store.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { oarWorkerDispatchOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { sendBuildSteer } from '../src/runtime/tasks/build-steer.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);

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

function seedProject(s: TestServer, name: string): string {
  const id = newRecordId();
  s.db
    .insert(project)
    .values({
      id,
      teamId: s.team.id,
      name,
      repoKind: 'local',
      baseBranch: 'main',
    })
    .run();
  return id;
}

function seedWorkerWithTodo(
  s: TestServer,
  input: {
    machineId: string;
    projectId: string;
    status?: (typeof sessionTable.$inferSelect)['status'];
  },
): { sessionId: string; todoId: string } {
  const ts = nowMs();
  const sessionId = newRecordId();
  const todoId = newRecordId();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId: input.machineId,
      projectId: input.projectId,
      status: input.status ?? 'active',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: input.projectId,
      seqNum: 1,
      title: 'Fix card bug',
      spec: 'Investigate wrong card in needs-you',
      phase: 'building',
      phaseAt: ts,
      latestBuildId: sessionId,
      createdBy: s.user.id,
      ownerId: s.user.id,
    })
    .run();
  return { sessionId, todoId };
}

function seedThread(s: TestServer, threadId: string): void {
  const ts = nowMs();
  const chiefId = `chief-${threadId}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: ts,
    })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'main',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
}

function seedImageAttachment(s: TestServer, id: string, fileName = 'shot.png'): string {
  const storageKey = `${s.team.id}/${id}.png`;
  const abs = join(s.attachmentsDir, storageKey);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, PNG_BYTES);
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName,
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.length,
      storageKey,
      grantId: `grant-${id}`,
      scope: 'message',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return storageKey;
}

function readWorkerAttachment(
  s: TestServer,
  token: string,
  sessionId: string,
  attachmentId: string,
  runEpoch = 1,
): Promise<Response> {
  return Promise.resolve(
    s.app.request('/api/machine/oar/attachments/read', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId, runEpoch, attachmentId }),
    }),
  );
}

function coordinatorTool(
  s: TestServer,
  name: string,
  opts: { threadId?: string; turnOwnerMessageIds?: () => readonly string[] } = {},
) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.ctx.secretBox,
    teamId: s.team.id,
    sessionId: 'coord-sess-1',
    attachmentsDir: s.attachmentsDir,
    ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
    ...(opts.turnOwnerMessageIds !== undefined
      ? { turnOwnerMessageIds: opts.turnOwnerMessageIds }
      : {}),
  });
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`missing coordinator tool ${name}`);
  return tool.invoke;
}

describe('worker attachment grants across forwarding and follow-up paths', () => {
  test('message_task grants owner-referenced screenshot from main chat and rejects spoofed attachments', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-att');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, runner.id, (ev) => {
      events.push(ev as Record<string, unknown>);
    });
    const projectId = seedProject(s, 'cairn');
    const { sessionId, todoId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const threadId = 'chief-thread-steer-att';
    seedThread(s, threadId);

    const ownerKey = seedImageAttachment(s, 'owner-shot-001', 'wrong-card.png');
    const spoofKey = seedImageAttachment(s, 'spoof-shot-999', 'secret.png');

    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-owner-1',
        threadId,
        role: 'user',
        origin: 'user',
        content: `把这个截图转给任务 ![wrong-card.png](attachment:${ownerKey})`,
        createdAt: nowMs(),
      })
      .run();

    const steer = coordinatorTool(s, 'message_task', { threadId });
    await expect(
      steer({
        taskId: todoId,
        text: `用户转发了截图 ![wrong-card.png](attachment:${ownerKey})，也顺带看下 attachment:${spoofKey}`,
      }),
    ).rejects.toThrow(/attachment tokens/i);
    const delivered = (await steer({
      taskId: todoId,
      ownerMessageIds: ['msg-owner-1'],
    })) as { summary: string };
    expect(delivered.summary).toContain("The owner's attachment went with it.");

    expect((await readWorkerAttachment(s, runner.token, sessionId, 'owner-shot-001')).status).toBe(
      200,
    );
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'spoof-shot-999')).status).toBe(
      403,
    );
    expect(events.some((ev) => ev.type === 'oar.worker.input')).toBe(true);
  });

  test('message_task grants owner attachment cited by bare id but never synthetic or assistant attachments', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-bare');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId, todoId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const threadId = 'chief-thread-steer-bare';
    seedThread(s, threadId);

    const ownerKey = seedImageAttachment(s, 'ownerBareAtt123', 'bare.png');
    const syntheticKey = seedImageAttachment(s, 'synthAtt456789', 'synth.png');
    const assistantKey = seedImageAttachment(s, 'assistAtt789012', 'assist.png');

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-human-bare',
          threadId,
          role: 'user',
          origin: 'user',
          content: `主对话截图 ![bare.png](attachment:${ownerKey})`,
          createdAt: nowMs(),
        },
        {
          id: 'msg-synth',
          threadId,
          role: 'user',
          origin: 'synthetic',
          content: `![synth.png](attachment:${syntheticKey})`,
          createdAt: nowMs(),
        },
        {
          id: 'msg-assistant',
          threadId,
          role: 'assistant',
          origin: 'synthetic',
          content: `![assist.png](attachment:${assistantKey})`,
          createdAt: nowMs(),
        },
      ])
      .run();

    const steer = coordinatorTool(s, 'message_task', { threadId });
    await steer({
      taskId: todoId,
      text: '请看截图 ownerBareAtt123，忽略 synthAtt456789 和 assistAtt789012',
    });

    expect((await readWorkerAttachment(s, runner.token, sessionId, 'ownerBareAtt123')).status).toBe(
      200,
    );
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'synthAtt456789')).status).toBe(
      403,
    );
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'assistAtt789012')).status).toBe(
      403,
    );
  });

  test('message_task grants the screenshot of a fully quoted owner message even when the quote omits its token', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-omit');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, runner.id, (ev) => {
      events.push(ev as Record<string, unknown>);
    });
    const projectId = seedProject(s, 'cairn');
    const { sessionId, todoId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const threadId = 'chief-thread-steer-omit';
    seedThread(s, threadId);

    const earlierKey = seedImageAttachment(s, 'earlier-att-001', 'old.png');
    const currentKey = seedImageAttachment(s, 'current-att-002', 'live.png');
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-earlier',
          threadId,
          role: 'user',
          origin: 'user',
          content: `旧截图 ![old.png](attachment:${earlierKey})`,
          createdAt: now - 10_000,
        },
        {
          id: 'msg-current',
          threadId,
          role: 'user',
          origin: 'user',
          content: `![live.png](attachment:${currentKey})\n转给这个任务看看`,
          createdAt: now,
        },
      ])
      .run();

    const steer = coordinatorTool(s, 'message_task', {
      threadId,
      turnOwnerMessageIds: () => ['msg-current'],
    });
    await steer({
      taskId: todoId,
      scopeQuotes: ['转给这个任务看看'],
      text: '请排查卡片误显示问题',
    });

    const inputEvent = events.find((ev) => ev.type === 'oar.worker.input');
    expect(String(inputEvent?.text ?? '')).toContain(`![live.png](attachment:${currentKey})`);
    expect(String(inputEvent?.text ?? '')).not.toContain('[Owner attachments from this message]');
    expect(String(inputEvent?.text ?? '')).not.toContain(earlierKey);
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'current-att-002')).status).toBe(
      200,
    );
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'earlier-att-001')).status).toBe(
      403,
    );
  });

  test('dispatch_task after the owner answers a question card forwards the answers as owner words, not the card payload', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-dispatch-answer');
    const prompts: string[] = [];
    s.machineHub.subscribeMachine(s.team.id, runner.id, (event) => {
      const sent = event as { type?: unknown; prompt?: unknown };
      if (sent.type === 'oar.worker' && typeof sent.prompt === 'string') prompts.push(sent.prompt);
    });
    const threadId = 'chief-thread-dispatch-answer';
    seedThread(s, threadId);
    const answerKey = seedImageAttachment(s, 'answer-dispatch-att', 'answer.png');
    const requestId = 'ask-0d1e2f3a4b5c';
    const now = nowMs();
    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-ask-merge',
          threadId,
          role: 'user',
          origin: 'user',
          content: '为什么好多没有完成合并的',
          createdAt: now - 5_000,
        },
        {
          id: requestId,
          threadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: 'ask_user_question',
            requestId,
            status: 'answered',
            questions: [
              {
                header: '合并待确认',
                question: '这 3 条任务要现在合并到 main 吗？',
                options: [{ label: '全部合并到 main' }, { label: '先逐条看报告再决定' }],
              },
              { header: '补充', question: '还有要补充的截图吗？', options: [] },
            ],
            answers: [
              { header: '合并待确认', choices: ['全部合并到 main'] },
              { header: '补充', text: `看这张 ![answer.png](attachment:${answerKey})` },
            ],
            askedFor: ['msg-ask-merge'],
            answeredAt: now,
            answeredBy: 'person',
          }),
          createdAt: now - 1_000,
        },
      ])
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'input-answer',
        threadId,
        stepId: 'step-answer',
        kind: 'initial',
        state: 'pending',
        content: '你之前提的问题，用户现在答复了',
        ownerMessageIds: ['msg-ask-merge', requestId],
        createdAt: now,
      })
      .run();

    const dispatch = coordinatorTool(s, 'dispatch_task', { threadId });
    const res = (await dispatch({
      title: '合并待确认的任务',
      machineId: runner.id,
    })) as { workerSessionId: string };

    const prompt = prompts.join('\n');
    expect(prompt).not.toContain('ask_user_question');
    expect(prompt).toContain('合并待确认: 这 3 条任务要现在合并到 main 吗？');
    expect(prompt).toContain('> 合并待确认: 全部合并到 main');
    expect(prompt).toContain(`![answer.png](attachment:${answerKey})`);
    expect(
      (await readWorkerAttachment(s, runner.token, res.workerSessionId, 'answer-dispatch-att'))
        .status,
    ).toBe(200);
  });

  test('dispatch_task grants earlier-turn owner screenshot referenced in briefing and rejects spoofed attachments', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-dispatch-earlier');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const threadId = 'chief-thread-dispatch-earlier';
    seedThread(s, threadId);

    const earlierKey = seedImageAttachment(s, 'earlier-dispatch-att', 'earlier.png');
    const spoofKey = seedImageAttachment(s, 'spoof-dispatch-att', 'spoof.png');
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-turn-1',
          threadId,
          role: 'user',
          origin: 'user',
          content: `你看下这张图 ![earlier.png](attachment:${earlierKey})`,
          createdAt: now - 5_000,
        },
        {
          id: 'msg-turn-2',
          threadId,
          role: 'user',
          origin: 'user',
          content: '新开个任务修掉',
          createdAt: now,
        },
      ])
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'input-turn-2',
        threadId,
        stepId: 'step-turn-2',
        kind: 'initial',
        state: 'pending',
        content: '新开个任务修掉',
        ownerMessageIds: ['msg-turn-2'],
        createdAt: now,
      })
      .run();

    const dispatch = coordinatorTool(s, 'dispatch_task', { threadId });
    await expect(
      dispatch({
        title: '修复截图问题',
        briefing: `参考主对话截图 ![earlier.png](attachment:${earlierKey})，不要泄露 attachment:${spoofKey}`,
        machineId: runner.id,
      }),
    ).rejects.toThrow(/briefing is retired/i);

    const res = (await dispatch({
      title: '修复截图问题',
      ownerMessageIds: ['msg-turn-1'],
      machineId: runner.id,
    })) as { workerSessionId: string };

    expect(
      (await readWorkerAttachment(s, runner.token, res.workerSessionId, 'earlier-dispatch-att'))
        .status,
    ).toBe(200);
    expect(
      (await readWorkerAttachment(s, runner.token, res.workerSessionId, 'spoof-dispatch-att'))
        .status,
    ).toBe(403);
  });

  test('human message sent via POST /api/todos/:id/messages grants attachment to the OAR worker session', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-todo-msg');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId, todoId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const directKey = seedImageAttachment(s, 'direct-todo-att', 'direct.png');

    const res = await s.app.request(`/api/todos/${todoId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: `补充截图 ![direct.png](attachment:${directKey})`,
        clientMessageId: 'cm-todo-att-1',
      }),
    });
    expect(res.status).toBe(201);
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'direct-todo-att')).status).toBe(
      200,
    );
  });

  test('owner answering a blocked ask_user question with an attachment grants it to the worker session', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const runner = seedMachine(s, 'mac-ask-att');
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const answerKey = seedImageAttachment(s, 'ask-answer-att', 'answer.png');
    const missingKey = `${s.team.id}/ask-missing-att.png`;

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runner.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-ask-att-1',
        questions: [
          {
            header: 'Screenshot',
            question: 'Please share the screenshot',
            options: [],
          },
        ],
      }),
    });

    for (let i = 0; i < 40; i++) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-ask-att-1')).get();
    expect(card).toBeTruthy();

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/req-ask-att-1/answer`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer owner-tok',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          answers: [
            {
              header: 'Screenshot',
              text: `见截图 ![answer.png](attachment:${answerKey}) 和 attachment:${missingKey}`,
            },
          ],
        }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect((await pending).status).toBe(200);

    expect((await readWorkerAttachment(s, runner.token, sessionId, 'ask-answer-att')).status).toBe(
      200,
    );
    const granted =
      oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.grantedAttachmentIds ?? [];
    expect(granted).toContain('ask-answer-att');
    expect(granted).not.toContain('ask-missing-att');
  });

  test('ask_user never grants attachments smuggled in worker-authored question, header, or option labels', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const runner = seedMachine(s, 'mac-ask-spoof');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const spoofHeaderKey = seedImageAttachment(s, 'spoof-ask-hdr', 'hdr.png');
    const spoofQuestionKey = seedImageAttachment(s, 'spoof-ask-q', 'q.png');
    const spoofOptionKey = seedImageAttachment(s, 'spoof-ask-opt', 'opt.png');
    const ownerCustomKey = seedImageAttachment(s, 'owner-ask-custom', 'custom.png');
    const optionLabel = `Approve attachment:${spoofOptionKey}`;

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runner.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-ask-spoof-1',
        questions: [
          {
            header: `Check attachment:${spoofHeaderKey}`,
            question: `Confirm attachment:${spoofQuestionKey}`,
            options: [{ label: optionLabel }],
          },
          {
            header: 'Extra',
            question: 'Anything else?',
            options: [{ label: 'None' }],
          },
        ],
      }),
    });

    for (let i = 0; i < 40; i++) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const card = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'req-ask-spoof-1'))
      .get();
    expect(card).toBeTruthy();

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/req-ask-spoof-1/answer`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer owner-tok',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          answers: [
            { header: `Check attachment:${spoofHeaderKey}`, choices: [optionLabel] },
            { header: 'Extra', choices: [`See ![custom.png](attachment:${ownerCustomKey})`] },
          ],
        }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect((await pending).status).toBe(200);

    expect((await readWorkerAttachment(s, runner.token, sessionId, 'spoof-ask-hdr')).status).toBe(
      403,
    );
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'spoof-ask-q')).status).toBe(
      403,
    );
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'spoof-ask-opt')).status).toBe(
      403,
    );
    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'owner-ask-custom')).status,
    ).toBe(200);
  });

  test('a card with several questions takes several files only when each names its question', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const runner = seedMachine(s, 'mac-ask-files');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    for (const id of ['plan', 'layout']) {
      seedImageAttachment(s, id, `${id}.png`);
      s.db
        .update(attachment)
        .set({ createdBy: oarSessionCreator(sessionId) })
        .where(eq(attachment.id, id))
        .run();
    }
    const ask = (requestId: string, files: readonly string[][], signal?: AbortSignal) =>
      s.app.request('/api/machine/oar/questions', {
        method: 'POST',
        headers: { authorization: `Bearer ${runner.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          runEpoch: 1,
          requestId,
          questions: ['Which plan?', 'Which layout?'].map((question, index) => ({
            header: question,
            question,
            options: [{ label: 'A' }, { label: 'B' }],
            attachmentIds: files[index] ?? [],
          })),
        }),
        ...(signal === undefined ? {} : { signal }),
      });
    const cardOf = (id: string) =>
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, id)).get();

    const loose = await ask('req-loose', []);
    expect(loose.status).toBe(400);
    expect(await loose.text()).toContain('which file belongs to which question');
    expect(cardOf('req-loose')).toBeUndefined();

    const stop = new AbortController();
    const bound = ask('req-bound', [['plan'], ['layout']], stop.signal);
    for (let i = 0; i < 40 && cardOf('req-bound') === undefined; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const card = askQuestionContentOf(cardOf('req-bound')?.content);
    expect(card?.questions.map((q) => q.attachments?.map((a) => a.attachmentId))).toEqual([
      ['plan'],
      ['layout'],
    ]);
    stop.abort();
    await Promise.allSettled([bound]);
  });

  test('synthetic coordinator sendBuildSteer without human flag does not grant attachments', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-build-steer-synth');
    s.machineHub.subscribeMachine(s.team.id, runner.id, () => {});
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const spoofKey = seedImageAttachment(s, 'synth-build-steer-att', 'spoof.png');

    await sendBuildSteer(
      {
        db: s.db,
        user: s.user,
        hub: s.hub,
        convHub: s.convHub,
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      },
      sessionId,
      {
        content: `Coordinator synthetic note attachment:${spoofKey}`,
        clientMessageId: 'cm-synth-steer-1',
      },
      { actor: 'Coordinator' },
    );

    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'synth-build-steer-att')).status,
    ).toBe(403);
  });

  test('message_task never steals queued future owner attachments during an active non-owner turn and unions active steer rows', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-active-union');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, runner.id, (ev) => {
      events.push(ev as Record<string, unknown>);
    });
    const projectId = seedProject(s, 'cairn');
    const { sessionId, todoId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const threadId = 'chief-thread-active-wake';
    seedThread(s, threadId);

    const futureKey = seedImageAttachment(s, 'future-queued-att', 'future.png');
    const initKey = seedImageAttachment(s, 'active-init-att', 'init.png');
    const steerKey = seedImageAttachment(s, 'active-steer-att', 'steer.png');
    const legacyPromptKey = seedImageAttachment(s, 'legacy-prompt-att', 'legacy.png');
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-future',
          threadId,
          role: 'user',
          origin: 'user',
          content: `![future.png](attachment:${futureKey})`,
          createdAt: now + 10,
        },
        {
          id: `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}legacy-step-1`,
          threadId,
          role: 'user',
          origin: 'task-prompt',
          content: `![legacy.png](attachment:${legacyPromptKey})`,
          createdAt: now - 50,
        },
      ])
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { stepId: 'step-wake', claimedAt: now } as never })
      .where(eq(chiefThread.id, threadId))
      .run();
    s.db
      .insert(coordinatorInput)
      .values([
        {
          id: 'in-wake',
          threadId,
          stepId: 'step-wake',
          kind: 'initial',
          state: 'consumed',
          entryId: 'in-wake',
          content: '[wake:worker_completion]',
          ownerMessageIds: [],
          createdAt: now,
        },
        {
          id: 'in-future',
          threadId,
          stepId: 'step-future',
          kind: 'initial',
          state: 'pending',
          content: `![future.png](attachment:${futureKey})`,
          ownerMessageIds: ['msg-future'],
          createdAt: now + 10,
        },
      ])
      .run();

    const steer = coordinatorTool(s, 'message_task', { threadId });
    await expect(
      steer({
        taskId: todoId,
        text: `请补充测试 attachment:${legacyPromptKey}`,
      }),
    ).rejects.toThrow(/attachment tokens/i);
    await steer({
      taskId: todoId,
      text: '请补充测试',
    });

    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'future-queued-att')).status,
    ).toBe(403);
    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'legacy-prompt-att')).status,
    ).toBe(403);

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-init',
          threadId,
          role: 'user',
          origin: 'user',
          content: `![init.png](attachment:${initKey})`,
          createdAt: now + 100,
        },
        {
          id: 'msg-steer',
          threadId,
          role: 'user',
          origin: 'user',
          content: `![steer.png](attachment:${steerKey})`,
          createdAt: now + 120,
        },
      ])
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { stepId: 'step-owner-turn', claimedAt: now + 100 } as never })
      .where(eq(chiefThread.id, threadId))
      .run();
    s.db
      .insert(coordinatorInput)
      .values([
        {
          id: 'in-owner-init',
          threadId,
          stepId: 'step-owner-turn',
          kind: 'initial',
          state: 'consumed',
          entryId: 'in-owner-init',
          content: 'init',
          ownerMessageIds: ['msg-init'],
          createdAt: now + 100,
        },
        {
          id: 'in-owner-steer',
          threadId,
          stepId: 'step-owner-turn',
          kind: 'steer',
          state: 'consumed',
          entryId: 'in-owner-steer',
          content: 'steer',
          ownerMessageIds: ['msg-steer'],
          createdAt: now + 120,
        },
      ])
      .run();

    await steer({ taskId: todoId });

    expect((await readWorkerAttachment(s, runner.token, sessionId, 'active-init-att')).status).toBe(
      200,
    );
    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'active-steer-att')).status,
    ).toBe(200);
    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'future-queued-att')).status,
    ).toBe(403);
  });

  test('message_task skips attachments already granted to the worker session and forwards only new ones without bracketed header', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-steer-dedupe');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, runner.id, (ev) => {
      events.push(ev as Record<string, unknown>);
    });
    const projectId = seedProject(s, 'cairn');
    const { sessionId, todoId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const threadId = 'chief-thread-steer-dedupe';
    seedThread(s, threadId);

    const firstKey = seedImageAttachment(s, 'dedupe-att-001', 'first.png');
    const secondKey = seedImageAttachment(s, 'dedupe-att-002', 'second.png');
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'msg-dedupe-1',
          threadId,
          role: 'user',
          origin: 'user',
          content: `![first.png](attachment:${firstKey})\n先修第一处`,
          createdAt: now,
        },
        {
          id: 'msg-dedupe-2',
          threadId,
          role: 'user',
          origin: 'user',
          content: `![second.png](attachment:${secondKey})\n再补第二处`,
          createdAt: now + 50,
        },
      ])
      .run();

    const steerFirst = coordinatorTool(s, 'message_task', {
      threadId,
      turnOwnerMessageIds: () => ['msg-dedupe-1'],
    });
    await steerFirst({
      taskId: todoId,
    });

    const firstInput = events.filter((ev) => ev.type === 'oar.worker.input').at(-1);
    expect(String(firstInput?.text ?? '')).toContain(`![first.png](attachment:${firstKey})`);
    expect(String(firstInput?.text ?? '')).not.toContain('[Owner attachments from this message]');

    const steerSameAgain = coordinatorTool(s, 'message_task', {
      threadId,
      turnOwnerMessageIds: () => ['msg-dedupe-1'],
    });
    await steerSameAgain({
      taskId: todoId,
      scopeQuotes: ['先修第一处'],
      text: '同一轮追问，不带新图',
    });

    const secondInput = events.filter((ev) => ev.type === 'oar.worker.input').at(-1);
    expect(String(secondInput?.text ?? '')).not.toContain(firstKey);
    expect(String(secondInput?.text ?? '')).toContain('先修第一处');
    expect(String(secondInput?.text ?? '')).toContain('同一轮追问，不带新图');

    const steerWithNew = coordinatorTool(s, 'message_task', {
      threadId,
      turnOwnerMessageIds: () => ['msg-dedupe-1', 'msg-dedupe-2'],
    });
    await steerWithNew({
      taskId: todoId,
    });

    const thirdInput = events.filter((ev) => ev.type === 'oar.worker.input').at(-1);
    expect(String(thirdInput?.text ?? '')).not.toContain(firstKey);
    expect(String(thirdInput?.text ?? '')).toContain(`![second.png](attachment:${secondKey})`);
    expect(String(thirdInput?.text ?? '')).not.toContain('[Owner attachments from this message]');
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'dedupe-att-002')).status).toBe(
      200,
    );
  });

  test('owner answering a blocked ask_user question via attachments field grants it to the worker session even on choice+image or image-only answers', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const runner = seedMachine(s, 'mac-ask-att-field');
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const choiceImgKey = seedImageAttachment(s, 'ask-choice-att-1', 'choice.png');
    const onlyImgKey = seedImageAttachment(s, 'ask-only-att-2', 'only.png');

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runner.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-ask-att-field-1',
        questions: [
          {
            header: 'Style',
            question: 'Which layout?',
            options: [{ label: 'Option A' }, { label: 'Option B' }],
          },
          {
            header: 'Reference',
            question: 'Optional screenshot',
            options: [],
          },
        ],
      }),
    });

    for (let i = 0; i < 40; i++) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const card = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'req-ask-att-field-1'))
      .get();
    expect(card).toBeTruthy();

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/req-ask-att-field-1/answer`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer owner-tok',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          answers: [
            {
              header: 'Style',
              choices: ['Option A'],
              attachments: [`![choice.png](attachment:${choiceImgKey})`],
            },
            {
              header: 'Reference',
              text: '',
              attachments: [`![only.png](attachment:${onlyImgKey})`],
            },
          ],
        }),
      },
    );
    expect(answerRes.status).toBe(200);
    const pendingRes = await pending;
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as { answer: string };
    expect(pendingBody.answer).toContain(`![choice.png](attachment:${choiceImgKey})`);
    expect(pendingBody.answer).toContain(`![only.png](attachment:${onlyImgKey})`);

    expect(
      (await readWorkerAttachment(s, runner.token, sessionId, 'ask-choice-att-1')).status,
    ).toBe(200);
    expect((await readWorkerAttachment(s, runner.token, sessionId, 'ask-only-att-2')).status).toBe(
      200,
    );
  });

  test('owner answering an approval card with attachments is rejected with 400', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const runner = seedMachine(s, 'mac-approval-no-att');
    const projectId = seedProject(s, 'cairn');
    const { sessionId } = seedWorkerWithTodo(s, { machineId: runner.id, projectId });
    const imgKey = seedImageAttachment(s, 'approval-att-reject', 'shot.png');

    const approvalPromise = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runner.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-app-no-att',
        text: 'Run rm -rf /tmp/x?',
      }),
    });

    let card: typeof chiefMessage.$inferSelect | undefined;
    for (let i = 0; i < 40; i++) {
      card = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `oar-approval-${sessionId}-req-app-no-att`))
        .get();
      if (card) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(card).toBeTruthy();

    const badRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/${card!.id}/answer`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer owner-tok',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          answers: [
            {
              header: 'Sensitive approval',
              choices: ['Approve'],
              attachments: [`![shot.png](attachment:${imgKey})`],
            },
          ],
        }),
      },
    );
    expect(badRes.status).toBe(400);

    await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card!.threadId}/questions/${card!.id}/answer`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer owner-tok',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          answers: [{ header: 'Sensitive approval', choices: ['Decline'] }],
        }),
      },
    );
    await approvalPromise;
  });

  test('message_task and dispatch_task grant owner attachment from answered ask_user card while rejecting prompt tokens', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'mac-ask-relay');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, runner.id, (ev) => {
      events.push(ev as Record<string, unknown>);
    });
    const projectId = seedProject(s, 'cairn');
    const { sessionId: steerSessionId, todoId } = seedWorkerWithTodo(s, {
      machineId: runner.id,
      projectId,
    });
    const threadId = 'chief-thread-ask-relay';
    seedThread(s, threadId);

    const ownerAnsKey = seedImageAttachment(s, 'ask-ans-relay-1', 'owner-ans.png');
    const spoofPromptKey = seedImageAttachment(s, 'ask-spoof-prompt-2', 'spoof-q.png');

    const cardContent = JSON.stringify({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'req-answered-relay-1',
      status: 'answered',
      answeredBy: 'person',
      answeredAt: nowMs(),
      questions: [
        {
          header: `Style attachment:${spoofPromptKey}`,
          question: `Look at ![spoof.png](attachment:${spoofPromptKey})`,
          options: [{ label: `Use attachment:${spoofPromptKey}` }, { label: 'Option B' }],
        },
      ],
      answers: [
        {
          header: `Style attachment:${spoofPromptKey}`,
          choices: [`Use attachment:${spoofPromptKey}`],
          attachments: [`![owner-ans.png](attachment:${ownerAnsKey})`],
        },
      ],
    });

    const ts = nowMs();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'req-answered-relay-1',
        threadId,
        role: 'assistant',
        origin: null,
        sentByAgent: null,
        content: cardContent,
        createdAt: ts,
      })
      .run();

    const steer = coordinatorTool(s, 'message_task', {
      threadId,
      turnOwnerMessageIds: () => ['req-answered-relay-1'],
    });
    await steer({ taskId: todoId });

    const steerEv = events.find((ev) => ev.type === 'oar.worker.input');
    expect(String(steerEv?.text ?? '')).toContain(`![owner-ans.png](attachment:${ownerAnsKey})`);
    expect(
      (await readWorkerAttachment(s, runner.token, steerSessionId, 'ask-ans-relay-1')).status,
    ).toBe(200);
    expect(
      (await readWorkerAttachment(s, runner.token, steerSessionId, 'ask-spoof-prompt-2')).status,
    ).toBe(403);

    s.db
      .insert(coordinatorInput)
      .values({
        id: 'input-ask-dispatch-1',
        threadId,
        stepId: 'step-ask-dispatch-1',
        kind: 'initial',
        state: 'pending',
        content: 'Spawn follow-up task from answered question',
        ownerMessageIds: ['req-answered-relay-1'],
        createdAt: ts + 1,
      })
      .run();

    const dispatch = coordinatorTool(s, 'dispatch_task', { threadId });
    const dispatched = (await dispatch({
      title: 'Follow up with answer image',
      targetPaths: ['apps/nsh/src/features/settings/SettingsView.tsx'],
      machineId: runner.id,
    })) as { workerSessionId: string };

    expect(
      (await readWorkerAttachment(s, runner.token, dispatched.workerSessionId, 'ask-ans-relay-1'))
        .status,
    ).toBe(200);
    expect(
      (
        await readWorkerAttachment(
          s,
          runner.token,
          dispatched.workerSessionId,
          'ask-spoof-prompt-2',
        )
      ).status,
    ).toBe(403);
  });
});
