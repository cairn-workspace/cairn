import { join } from 'node:path';
import {
  ASK_USER_QUESTION_KIND,
  liveQuickReplies,
  newChiefThreadId,
  oarSessionCreator,
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  quickRepliesRowId,
} from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chiefMessage,
  chiefThread,
  machine,
  oarSessionFollowup,
  project,
  session as sessionTable,
  team,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { TURN_CLOSING_PROMPT } from '../src/prompts/coordinator.js';
import { renderDefaultShipPrompt } from '../src/prompts/ship.js';
import { WORKER_HAND_BACK_INSTRUCTIONS } from '../src/prompts/worker.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { createReplyToOwnerTool } from '../src/runtime/coordinator/communication-tools.js';
import { askQuestionContentOf } from '../src/runtime/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorDispatchRuntime } from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleAskUser } from '../src/runtime/coordinator/oar-coordinator-mcp-query.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { enqueueChiefStep } from '../src/runtime/coordinator/service.js';
import { recordTurnOutcome } from '../src/runtime/coordinator/turn-outcome.js';
import { renderWakeState, wakeStateToken } from '../src/runtime/coordinator/wake-state.js';
import { enrichLegacyUserRecordOrigin } from '../src/runtime/oar/worker-dispatch-followup-store.js';
import { completedWakePrompt } from '../src/runtime/oar/worker-todo-sync-prompts.js';
import { FAKE_ACCEPTED, makeFakeRuntime, makeFakeSession } from './fake-oar-session.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-contract-9021';

function createGlobalThread(s: TestServer): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
  const threadId = newChiefThreadId(newUuidv7());
  const now = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Global',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'antigravity',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return threadId;
}

function seedProject(s: TestServer, opts?: { repoKind?: 'github' | 'local'; githubRepo?: string }) {
  const id = newUuidv7();
  s.db
    .insert(project)
    .values({
      id,
      teamId: s.team.id,
      name: 'cairn-test',
      repoKind: opts?.repoKind ?? 'github',
      githubRepo: opts?.githubRepo ?? 'acme/cairn-test',
      baseBranch: 'main',
    })
    .run();
  return id;
}

function seedWorkerWithTodo(
  s: TestServer,
  input: {
    threadId: string;
    projectId: string;
    machineId: string;
    title: string;
    phase: 'needs_input' | 'waiting_merge' | 'done';
    hasChanges?: boolean;
  },
) {
  const sessionId = newRecordId();
  const todoId = newUuidv7();
  const now = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: input.machineId,
      parentChiefThreadId: input.threadId,
      projectId: input.projectId,
      status: 'completed',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: input.projectId,
      title: input.title,
      spec: input.title,
      phase: input.phase,
      hasChanges: input.hasChanges ?? true,
      latestBuildId: sessionId,
      phaseAt: now,
      seqNum: Math.floor(Math.random() * 10000) + 1,
    })
    .run();
  return { sessionId, todoId };
}

function seedDeliverable(
  s: TestServer,
  input: { sessionId: string; todoId: string; fileName: string; mimeType?: string },
) {
  const id = newRecordId();
  const ext = input.fileName.split('.').pop() ?? 'html';
  const now = nowMs();
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      todoId: input.todoId,
      scope: 'deliverable',
      fileName: input.fileName,
      mimeType: input.mimeType ?? 'text/html',
      storageKey: `${s.team.id}/${id}.${ext}`,
      sizeBytes: 256,
      grantId: `grant-${id}`,
      status: 'ready',
      createdBy: oarSessionCreator(input.sessionId),
      createdAt: now,
    })
    .run();
  return id;
}

describe('issue #9021: unified delivery report, ask_user, suggested replies, and merge workflow contracts', () => {
  test('ask_user(targetSessionId) auto-attaches owning Worker deliverables without leaking sibling Worker files', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    try {
      const mId = insertMachine(s, { name: 'runner-a' });
      const threadId = createGlobalThread(s);
      const projectId = seedProject(s);
      const workerA = seedWorkerWithTodo(s, {
        threadId,
        projectId,
        machineId: mId,
        title: 'Task A Report',
        phase: 'needs_input',
      });
      const workerB = seedWorkerWithTodo(s, {
        threadId,
        projectId,
        machineId: mId,
        title: 'Task B Sibling',
        phase: 'needs_input',
      });
      const reportA = seedDeliverable(s, {
        sessionId: workerA.sessionId,
        todoId: workerA.todoId,
        fileName: 'report-a.html',
      });
      const reportB = seedDeliverable(s, {
        sessionId: workerB.sessionId,
        todoId: workerB.todoId,
        fileName: 'report-b.html',
      });
      const deps = {
        db: s.db,
        store: oarStreamStoreOf(s.ctx),
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        hub: s.hub,
        convHub: s.convHub,
        user: s.user,
        teamId: s.team.id,
        threadId,
        sessionId: 'coord-sess-target',
        attachmentsDir: s.attachmentsDir,
      };
      const res = (await handleAskUser(deps, createCoordinatorDispatchRuntime(deps), {
        targetSessionId: workerA.sessionId,
        questions: [
          {
            header: '验收确认',
            question: '请查看验收报告后确认是否继续。',
            options: [{ label: '确认' }, { label: '先修改' }],
          },
        ],
      })) as { requestId: string };
      const msg = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, res.requestId)).get();
      const card = askQuestionContentOf(msg?.content);
      expect(card?.attachments?.map((a) => a.attachmentId)).toContain(reportA);
      expect(card?.attachments?.map((a) => a.attachmentId)).not.toContain(reportB);
    } finally {
      s.dispose();
    }
  });

  test('completedWakePrompt exposes attachmentId for each surfaced deliverable', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    try {
      const mId = insertMachine(s, { name: 'runner-wake' });
      const threadId = createGlobalThread(s);
      const projectId = seedProject(s);
      const w = seedWorkerWithTodo(s, {
        threadId,
        projectId,
        machineId: mId,
        title: 'UI Verification',
        phase: 'needs_input',
      });
      const todoRow = s.db.select().from(todo).where(eq(todo.id, w.todoId)).get()!;
      const prompt = completedWakePrompt(
        {
          ...todoRow,
          decisions: [],
          request: null,
        } as never,
        'Done with report.',
        [
          {
            id: 'att_report_123',
            fileName: 'acceptance.html',
            mimeType: 'text/html',
            storageKey: `${s.team.id}/att_report_123.html`,
          },
        ],
        [
          {
            id: 'att_report_123',
            fileName: 'acceptance.html',
            mimeType: 'text/html',
            storageKey: `${s.team.id}/att_report_123.html`,
          },
        ],
        w.sessionId,
      );
      expect(prompt).toContain('att_report_123');
      expect(prompt).toContain('acceptance.html');
    } finally {
      s.dispose();
    }
  });

  test('prompt contracts align worker.ts, coordinator.ts, communication-tools.ts, wake-state.ts, and ship.ts', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    try {
      const mId = insertMachine(s, { name: 'runner-prompt' });
      const threadId = createGlobalThread(s);
      const projectId = seedProject(s);
      const w = seedWorkerWithTodo(s, {
        threadId,
        projectId,
        machineId: mId,
        title: 'Draft Report Task',
        phase: 'needs_input',
      });

      expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/acceptance report|HTML/i);
      expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/ask_user/i);
      expect(TURN_CLOSING_PROMPT).toMatch(/targetSessionId|mergeSessionId/);
      expect(TURN_CLOSING_PROMPT).not.toMatch(/not `ask_user`/i);

      const replyTool = createReplyToOwnerTool({
        resolveTurn: () => ({ turnId: 't1', threadId }),
        record: () => ({ ok: true }),
      });
      expect(replyTool.description).not.toMatch(/do not use ask_user for a wake report/i);
      expect(
        (replyTool.inputSchema as { properties?: Record<string, unknown> }).properties
          ?.attachmentIds,
      ).toBeDefined();

      const closingText = renderWakeState(
        s.db,
        wakeStateToken('closing', w.todoId, { sessionId: w.sessionId }),
        { threadId, stepId: 'step-close-1' },
      );
      expect(closingText).toContain(`targetSessionId=${w.sessionId}`);
      expect(closingText).not.toContain('or summarize briefly via reply_to_owner');

      const shipPrompt = renderDefaultShipPrompt({
        repoKind: 'github',
        taskBranch: 'cairn/task-abc',
        baseBranch: 'main',
      });
      expect(shipPrompt).toMatch(/ready/i);
      expect(shipPrompt).toContain('approved');
      expect(shipPrompt).toMatch(/merge queue/i);
      expect(shipPrompt).toMatch(/poll|until merged/i);
      expect(shipPrompt).toMatch(/CI.*green|checks.*pass/i);
    } finally {
      s.dispose();
    }
  });

  test('reply_to_owner delivers authorized attachmentIds, blocks foreign attachments, and never repeats a file the thread already shows', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const mId = insertMachine(s, { name: 'runner-reply-att' });
    const threadId = createGlobalThread(s);
    const projectId = seedProject(s);
    const workerA = seedWorkerWithTodo(s, {
      threadId,
      projectId,
      machineId: mId,
      title: 'Worker A HTML',
      phase: 'done',
    });
    const reportA = seedDeliverable(s, {
      sessionId: workerA.sessionId,
      todoId: workerA.todoId,
      fileName: 'verify-a.html',
    });
    const foreignAttId = newRecordId();
    s.db
      .insert(team)
      .values({ id: 'other-team', name: 'Other Team', createdAt: nowMs() })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(attachment)
      .values({
        id: foreignAttId,
        teamId: 'other-team',
        scope: 'deliverable',
        fileName: 'secret.html',
        mimeType: 'text/html',
        storageKey: `other-team/${foreignAttId}.html`,
        sizeBytes: 100,
        grantId: `grant-${foreignAttId}`,
        status: 'ready',
        createdBy: 'session:foreign-sess',
        createdAt: nowMs(),
      })
      .run();

    // Surface workerA's deliverable into the thread so it is authorized
    s.db
      .insert(chiefMessage)
      .values({
        id: `worker-attach-${reportA}`,
        threadId,
        role: 'assistant',
        content: `![verify-a.html](attachment:${s.team.id}/${reportA}.html)`,
        createdAt: nowMs() - 1000,
      })
      .run();

    seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-neon' });
    const invokeReply = (turnId: string, args: Record<string, unknown>) =>
      createReplyToOwnerTool({
        resolveTurn: () => ({ turnId, threadId }),
        record: (input) => recordTurnOutcome({ db: s.db, ...input }),
      }).invoke(args);

    let stepExplicit = '';
    let stepAuto = '';
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        convHub: s.convHub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({
        overrides: {
          antigravity: makeFakeRuntime(
            {
              id: 'antigravity',
              async session() {
                const observers = new Set<(r: never) => void>();
                let turn = 0;
                return makeFakeSession({
                  id: 'coord-fake-att',
                  rawEvents(obs) {
                    observers.add(obs);
                    return () => observers.delete(obs);
                  },
                  async prompt() {
                    turn += 1;
                    const current = turn;
                    queueMicrotask(async () => {
                      if (current === 1) {
                        await invokeReply(stepExplicit, {
                          text: '附上验收报告。',
                          attachmentIds: [reportA, foreignAttId],
                        });
                      } else {
                        await invokeReply(stepAuto, {
                          text: '任务已完成，请审阅。',
                          attachmentIds: [reportA],
                        });
                      }
                      for (const obs of observers) {
                        obs({
                          kind: 'frame',
                          seq: current,
                          receivedAt: Date.now(),
                          sessionId: 'coord-fake-att',
                          agentPath: [],
                          body: {
                            type: 'assistant',
                            events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
                          },
                        } as never);
                      }
                    });
                    return FAKE_ACCEPTED;
                  },
                });
              },
            },
            { baseId: 'pi' },
          ),
        },
      }),
      tickMs: 60_000,
    });

    try {
      s.db
        .insert(chiefMessage)
        .values({
          id: 'owner-asks-report',
          threadId,
          role: 'user',
          content: '把验收报告再发我一次',
          createdAt: nowMs(),
        })
        .run();
      stepExplicit = enqueueChiefStep({ db: s.db, hub: s.hub, user: s.user }, threadId, {
        prompt: '把验收报告再发我一次',
        ownerMessageIds: ['owner-asks-report'],
        trigger: 'user',
      });
      coordinator.wake(threadId);
      await coordinator.idle();

      const explicitRow = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${stepExplicit}`))
        .get();
      const explicitText = JSON.stringify(explicitRow?.content);
      expect(explicitText).toContain(`${s.team.id}/${reportA}.html`);
      expect(explicitText).not.toContain(foreignAttId);

      stepAuto = enqueueChiefStep({ db: s.db, hub: s.hub, user: s.user }, threadId, {
        prompt: `Task [Worker A HTML](todo:${workerA.todoId}) (sessionId=${workerA.sessionId}) status=completed.\nThe Worker delivered these files, and the conversation already shows them: verify-a.html (HTML page) [attachmentId=${reportA}].`,
        ownerMessageIds: [],
        trigger: 'settle',
        provenance: 'runtime_fact',
      });
      coordinator.wake(threadId);
      await coordinator.idle();

      const autoRow = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-msg-${stepAuto}`))
        .get();
      expect(JSON.stringify(autoRow?.content)).not.toContain(`${s.team.id}/${reportA}.html`);
    } finally {
      await coordinator.close();
      s.dispose();
    }
  });

  test('relaysNeedsInputDecision suppresses quick replies only when a referenced needs_input task has an open ask_user card in the thread', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const mId = insertMachine(s, { name: 'runner-qr-gate' });
    const threadId = createGlobalThread(s);
    const projectId = seedProject(s);
    const taskNoCard = seedWorkerWithTodo(s, {
      threadId,
      projectId,
      machineId: mId,
      title: 'No Open Card Task',
      phase: 'needs_input',
    });
    const taskWithCard = seedWorkerWithTodo(s, {
      threadId,
      projectId,
      machineId: mId,
      title: 'Has Open Card Task',
      phase: 'needs_input',
    });
    s.db
      .insert(chiefMessage)
      .values({
        id: 'owner-zh-seed',
        threadId,
        role: 'user',
        content: '请帮我跟进任务进展。',
        createdAt: nowMs() - 5_000,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'open-card-task-b',
        threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'open-card-task-b',
          status: 'pending',
          todoId: taskWithCard.todoId,
          askedFor: [`oar-question-session:${taskWithCard.sessionId}`],
          questions: [{ header: '决策', question: '选哪个？', options: [{ label: 'A' }] }],
          answers: null,
        }),
        createdAt: nowMs() - 10_000,
      })
      .run();

    seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-neon' });
    let turn = 0;
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        convHub: s.convHub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({
        overrides: {
          antigravity: makeFakeRuntime(
            {
              id: 'antigravity',
              async session() {
                const observers = new Set<(r: never) => void>();
                return makeFakeSession({
                  id: 'coord-fake-qr',
                  rawEvents(obs) {
                    observers.add(obs);
                    return () => observers.delete(obs);
                  },
                  async prompt() {
                    turn += 1;
                    const text =
                      turn === 1
                        ? `查看 [No Open Card Task](todo:${taskNoCard.todoId})。<replies>["继续处理","看详情"]</replies>`
                        : `请看 [Has Open Card Task](todo:${taskWithCard.todoId})。<replies>["不要显示"]</replies>`;
                    queueMicrotask(() => {
                      for (const obs of observers) {
                        obs({
                          kind: 'frame',
                          seq: turn,
                          receivedAt: Date.now(),
                          sessionId: 'coord-fake-qr',
                          agentPath: [],
                          body: {
                            type: 'assistant',
                            events: [
                              { kind: 'text_delta', text },
                              { kind: 'turn_ended', outcome: { kind: 'completed' } },
                            ],
                          },
                        } as never);
                      }
                    });
                    return FAKE_ACCEPTED;
                  },
                });
              },
            },
            { baseId: 'pi' },
          ),
        },
      }),
      tickMs: 60_000,
    });
    try {
      const step1 = enqueueChiefStep({ db: s.db, hub: s.hub, user: s.user }, threadId, {
        prompt: `Wake [No Open Card Task](todo:${taskNoCard.todoId})`,
        ownerMessageIds: [],
        trigger: 'settle',
        provenance: 'runtime_fact',
      });
      coordinator.wake(threadId);
      await coordinator.idle();
      const rows1 = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .orderBy(asc(chiefMessage.createdAt))
        .all();
      expect(rows1.some((r) => r.id === quickRepliesRowId(step1))).toBe(true);
      expect(liveQuickReplies(rows1, { running: false })).toEqual(['继续处理', '看详情']);

      const step2 = enqueueChiefStep({ db: s.db, hub: s.hub, user: s.user }, threadId, {
        prompt: `Wake [Has Open Card Task](todo:${taskWithCard.todoId})`,
        ownerMessageIds: [],
        trigger: 'settle',
        provenance: 'runtime_fact',
      });
      coordinator.wake(threadId);
      await coordinator.idle();
      const rows2 = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .orderBy(asc(chiefMessage.createdAt))
        .all();
      expect(rows2.some((r) => r.id === quickRepliesRowId(step2))).toBe(false);
      expect(liveQuickReplies(rows2, { running: false })).toEqual([]);
    } finally {
      await coordinator.close();
      s.dispose();
    }
  });

  test('parked merge-approval answer emits structured questionAnswer and codified merge workflow only in agent prompt', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    try {
      const mId = insertMachine(s, { name: 'runner-merge-qa' });
      const mToken = `tok-${mId}`;
      s.db
        .update(machine)
        .set({ tokenHash: sha256Hex(mToken) })
        .where(eq(machine.id, mId))
        .run();
      const threadId = createGlobalThread(s);
      const projectId = seedProject(s, { repoKind: 'github', githubRepo: 'acme/cairn-test' });
      const w = seedWorkerWithTodo(s, {
        threadId,
        projectId,
        machineId: mId,
        title: 'Merge PR #9007 Task',
        phase: 'needs_input',
        hasChanges: true,
      });
      const imgId = seedDeliverable(s, {
        sessionId: w.sessionId,
        todoId: w.todoId,
        fileName: 'after.png',
        mimeType: 'image/png',
      });
      const imgToken = `![after.png](attachment:${s.team.id}/${imgId}.png)`;
      const reqId = 'q-merge-parked-1';
      s.db
        .insert(chiefMessage)
        .values({
          id: reqId,
          threadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: ASK_USER_QUESTION_KIND,
            requestId: reqId,
            status: 'pending',
            todoId: w.todoId,
            parkedAt: nowMs(),
            askedFor: [reqId, `oar-question-session:${w.sessionId}`],
            questions: [
              {
                header: '合并确认',
                question: '验收已完成，是否批准合并 Draft PR #9007 到 main？',
                options: [{ label: '批准合并' }, { label: '先修改' }],
              },
            ],
            answers: null,
          }),
          createdAt: nowMs(),
        })
        .run();

      const res = await s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${reqId}/answer`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            answers: [{ header: '合并确认', choices: ['批准合并'], attachments: [imgToken] }],
          }),
        },
      );
      expect(res.status).toBe(200);

      const followup = s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, `${QUESTION_ANSWER_FOLLOWUP_PREFIX}${reqId}`))
        .get();
      expect(followup).toBeDefined();
      expect(followup?.text).toContain(imgToken);
      expect(followup?.text).not.toContain(`  ${imgToken}`);
      expect(followup?.text).toMatch(/approved/i);
      expect(followup?.text).toMatch(/merge queue/i);
      expect(followup?.text).toMatch(/CI/i);

      const enriched = enrichLegacyUserRecordOrigin(s.db, w.sessionId, {
        text: followup?.text ?? '',
        clientMessageId: `${QUESTION_ANSWER_FOLLOWUP_PREFIX}${reqId}`,
      });
      expect(enriched.questionAnswer).toEqual({
        requestId: reqId,
        source: 'worker',
        items: [
          {
            header: '合并确认',
            question: '验收已完成，是否批准合并 Draft PR #9007 到 main？',
            answerText: '批准合并',
            attachments: [imgToken],
          },
        ],
      });
      expect(JSON.stringify(enriched.questionAnswer)).not.toContain('merge queue');
      expect(JSON.stringify(enriched.questionAnswer)).not.toContain('The owner answered');
    } finally {
      s.dispose();
    }
  });

  test('non-merge and revise/hold Worker answers do NOT append merge workflow instructions', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    try {
      const mId = insertMachine(s, { name: 'runner-nomerge-qa' });
      const threadId = createGlobalThread(s);
      const projectId = seedProject(s);
      const w = seedWorkerWithTodo(s, {
        threadId,
        projectId,
        machineId: mId,
        title: 'Revise Check Task',
        phase: 'needs_input',
      });
      const reqHold = 'q-hold-1';
      s.db
        .insert(chiefMessage)
        .values({
          id: reqHold,
          threadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: ASK_USER_QUESTION_KIND,
            requestId: reqHold,
            status: 'pending',
            todoId: w.todoId,
            parkedAt: nowMs(),
            askedFor: [reqHold, `oar-question-session:${w.sessionId}`],
            questions: [
              {
                header: '合并确认',
                question: '是否合并 PR #9007 到 main？',
                options: [{ label: '批准合并' }, { label: '先修改' }],
              },
            ],
            answers: null,
          }),
          createdAt: nowMs(),
        })
        .run();

      const res = await s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${reqHold}/answer`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            answers: [{ header: '合并确认', choices: ['先修改'] }],
          }),
        },
      );
      expect(res.status).toBe(200);
      const followup = s.db
        .select()
        .from(oarSessionFollowup)
        .where(
          eq(oarSessionFollowup.clientMessageId, `${QUESTION_ANSWER_FOLLOWUP_PREFIX}${reqHold}`),
        )
        .get();
      expect(followup?.text).not.toMatch(/merge queue/i);
      expect(followup?.text).not.toMatch(/--add-label approved/i);
    } finally {
      s.dispose();
    }
  });
});
