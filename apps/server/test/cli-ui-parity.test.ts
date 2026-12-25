import { ASK_USER_QUESTION_KIND, COMPACTION_ROW_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type CairnCliDriver,
  startCairnCliDriver,
} from '../../../eval/harness/cairn-cli-driver.js';
import {
  build,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  message,
  project,
  todo,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory/memory-files.js';
import { insertMachine, seedRoute } from './helpers.js';

interface CapturedCall {
  readonly method: string;
  readonly path: string;
  readonly status: number;
}

const activeDrivers: CairnCliDriver[] = [];

async function bootDriver(): Promise<CairnCliDriver> {
  const driver = await startCairnCliDriver();
  activeDrivers.push(driver);
  return driver;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeDrivers.length > 0) {
    await activeDrivers.pop()?.close();
  }
});

describe('cairn CLI ↔ apps/nsh UI 1-to-1 HTTP route parity on live scratch server', () => {
  test('every CLI command hits the exact same HTTP method and route as apps/nsh/src/api/', async () => {
    const driver = await bootDriver();
    const teamId = driver.server.team.id;
    const dataDir = driver.server.dataDir;

    const realFetch = globalThis.fetch.bind(globalThis);
    const captured: CapturedCall[] = [];
    let onThreadPoll: ((callIndex: number) => void) | undefined;
    let threadPollCount = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      const method = (init?.method ?? 'GET').toUpperCase();
      const response = await realFetch(input, init);
      captured.push({ method, path: parsed.pathname, status: response.status });
      if (method === 'GET' && parsed.pathname.startsWith(`/api/teams/${teamId}/chief/threads/`)) {
        threadPollCount += 1;
        onThreadPoll?.(threadPollCount);
      }
      return response;
    });

    const resetCaptured = () => {
      captured.length = 0;
    };
    const routesOf = () => captured.map((c) => `${c.method} ${c.path}`);

    seedRoute(driver.server, 'coordinator');
    const machineId = insertMachine(driver.server, { name: 'parity-runner', kind: 'local' });
    const unsubMachine = driver.server.machineHub.subscribeMachine(teamId, machineId, () => {});

    try {
      const projectId = newRecordId();
      driver.server.db
        .insert(project)
        .values({
          id: projectId,
          teamId,
          name: 'parity-project',
          repoKind: 'local',
          localPath: driver.homeDir,
        })
        .run();

      // 1. status & ls
      resetCaptured();
      const statusRes = await driver.status({ json: true });
      expect(statusRes.code, statusRes.stderr).toBe(0);
      expect(routesOf()).toContain('GET /api/instance');
      expect(routesOf()).toContain('GET /api/todos');

      resetCaptured();
      const lsRes = await driver.ls({ json: true });
      expect(lsRes.code, lsRes.stderr).toBe(0);
      expect(routesOf()).toEqual(['GET /api/todos']);

      // 2. run, send, logs, wait
      resetCaptured();
      const runRes = await driver.run('Parity task', {
        workspace: projectId,
        title: 'Parity task',
        noWait: true,
        json: true,
      });
      expect(runRes.code, runRes.stderr).toBe(0);
      const taskId = (runRes.json as { taskId: string }).taskId;
      expect(routesOf()).toEqual([`POST /api/projects/${projectId}/todos`]);

      const convId = newRecordId();
      const ts = nowMs();
      driver.server.db
        .insert(build)
        .values({
          id: convId,
          todoId: taskId,
          withPlan: false,
          prevPhase: 'todo',
          triggerSource: 'user',
          createdAt: ts,
        })
        .run();
      driver.server.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: convId })
        .where(eq(todo.id, taskId))
        .run();

      resetCaptured();
      const sendRes = await driver.send(taskId, 'Follow up', { json: true });
      expect(sendRes.code, sendRes.stderr).toBe(0);
      expect(routesOf()).toEqual([`POST /api/todos/${taskId}/messages`]);

      driver.server.db
        .insert(message)
        .values({
          id: newRecordId(),
          conversationId: convId,
          role: 'assistant',
          content: 'parity-ok',
          actor: 'agent',
          createdAt: ts + 1,
        })
        .run();
      driver.server.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, taskId)).run();

      resetCaptured();
      const logsRes = await driver.logs(taskId, { json: true });
      expect(logsRes.code, logsRes.stderr).toBe(0);
      expect(routesOf()).toEqual([
        `GET /api/todos/${taskId}`,
        `GET /api/conversations/${convId}/messages`,
      ]);

      resetCaptured();
      const waitRes = await driver.wait(taskId, { json: true, timeoutMs: 2_000 });
      expect(waitRes.code, waitRes.stderr).toBe(0);
      expect(routesOf()).toEqual([
        `GET /api/todos/${taskId}`,
        `GET /api/conversations/${convId}/messages`,
      ]);

      // 3. chat (main thread) -> POST /api/teams/:id/chief/threads
      resetCaptured();
      const chatMain = await driver.chat('hello main coordinator', { json: true });
      expect(chatMain.code, chatMain.stderr).toBe(0);
      const mainThreadId = (chatMain.json as { threadId: string }).threadId;
      expect(mainThreadId).toBeTruthy();
      expect(routesOf()).toEqual(['GET /api/instance', `POST /api/teams/${teamId}/chief/threads`]);

      // 4. chat --project -> POST /api/teams/:id/chief/channels/:projectId + POST /api/conversations/:channelTid/messages
      resetCaptured();
      const chatProj = await driver.chat('hello project channel', {
        project: projectId,
        json: true,
      });
      expect(chatProj.code, chatProj.stderr).toBe(0);
      const projThreadId = (chatProj.json as { threadId: string }).threadId;
      expect(projThreadId).toBeTruthy();
      expect(projThreadId).not.toBe(mainThreadId);
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `POST /api/teams/${teamId}/chief/channels/${projectId}`,
        `POST /api/conversations/${projThreadId}/messages`,
      ]);

      // 5. chat --thread --wait (polling GET /api/teams/:id/chief/threads/:tid until activeRun === null)
      driver.server.db
        .update(chiefThread)
        .set({ activeRun: { phase: 'chief' } })
        .where(eq(chiefThread.id, mainThreadId))
        .run();

      const pendingCardId = `q_${newRecordId()}`;
      threadPollCount = 0;
      onThreadPoll = (count) => {
        if (count === 1) {
          const replyAt = nowMs() + 10;
          driver.server.db
            .insert(chiefMessage)
            .values([
              {
                id: newRecordId(),
                threadId: mainThreadId,
                role: 'assistant',
                content: 'Coordinator reply verified',
                createdAt: replyAt,
              },
              {
                id: pendingCardId,
                threadId: mainThreadId,
                role: 'assistant',
                content: JSON.stringify({
                  kind: ASK_USER_QUESTION_KIND,
                  requestId: pendingCardId,
                  status: 'pending',
                  questions: [{ header: 'Env', question: 'Deploy to staging?', options: [] }],
                  answers: null,
                  askedFor: [],
                }),
                createdAt: replyAt + 1,
              },
            ])
            .run();
          driver.server.db
            .update(chiefThread)
            .set({ activeRun: null })
            .where(eq(chiefThread.id, mainThreadId))
            .run();
        }
      };

      resetCaptured();
      const chatWait = await driver.chat('poll me', {
        thread: mainThreadId,
        wait: true,
        pollMs: 10,
        timeoutMs: 3_000,
        json: true,
      });
      onThreadPoll = undefined;
      expect(chatWait.code, chatWait.stderr).toBe(0);
      expect(threadPollCount).toBeGreaterThanOrEqual(2);
      const waitJson = chatWait.json as {
        threadId: string;
        activeRun: unknown;
        output: string;
        pendingQuestions: Array<{ requestId: string }>;
      };
      expect(waitJson.threadId).toBe(mainThreadId);
      expect(waitJson.activeRun).toBeNull();
      expect(waitJson.output).toContain('Coordinator reply verified');
      expect(waitJson.pendingQuestions.map((q) => q.requestId)).toEqual([pendingCardId]);
      expect(routesOf()).toContain(`POST /api/conversations/${mainThreadId}/messages`);
      expect(routesOf()).toContain(`GET /api/teams/${teamId}/chief/threads/${mainThreadId}`);
      expect(routesOf()).toContain(`GET /api/conversations/${mainThreadId}/messages`);

      // 6. history (--thread and --project)
      resetCaptured();
      const histThread = await driver.history({ thread: mainThreadId, limit: 20, json: true });
      expect(histThread.code, histThread.stderr).toBe(0);
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `GET /api/conversations/${mainThreadId}/messages`,
      ]);

      resetCaptured();
      const histProj = await driver.history({ project: projectId, json: true });
      expect(histProj.code, histProj.stderr).toBe(0);
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `GET /api/teams/${teamId}/chief/threads`,
        `GET /api/conversations/${projThreadId}/messages`,
      ]);

      // 7. questions, answer, decline (question), and approve (approval)
      resetCaptured();
      const qList = await driver.questions({ json: true });
      expect(qList.code, qList.stderr).toBe(0);
      expect(
        (qList.json as { questions: Array<{ requestId: string }> }).questions.map(
          (q) => q.requestId,
        ),
      ).toContain(pendingCardId);
      expect(routesOf()).toContain(`GET /api/teams/${teamId}/chief/threads`);
      expect(routesOf()).toContain(`GET /api/conversations/${mainThreadId}/messages`);

      resetCaptured();
      const ansRes = await driver.answer(pendingCardId, 'yes staging', { json: true });
      expect(ansRes.code, JSON.stringify(ansRes.json ?? ansRes.stderr)).toBe(0);
      expect(routesOf()).toContain(
        `POST /api/teams/${teamId}/chief/threads/${mainThreadId}/questions/${pendingCardId}/answer`,
      );

      const secondCardId = `q_${newRecordId()}`;
      driver.server.db
        .insert(chiefMessage)
        .values({
          id: secondCardId,
          threadId: mainThreadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: ASK_USER_QUESTION_KIND,
            requestId: secondCardId,
            status: 'pending',
            questions: [{ header: 'Skip', question: 'Optional?', options: [] }],
            answers: null,
            askedFor: [],
          }),
          createdAt: nowMs() + 20,
        })
        .run();

      resetCaptured();
      const declRes = await driver.decline(secondCardId, { json: true });
      expect(declRes.code, declRes.stderr).toBe(0);
      expect(routesOf()).toContain(
        `POST /api/teams/${teamId}/chief/threads/${mainThreadId}/questions/${secondCardId}/cancel`,
      );

      const approvalCardId = `q_${newRecordId()}`;
      driver.server.db
        .insert(chiefMessage)
        .values({
          id: approvalCardId,
          threadId: mainThreadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: ASK_USER_QUESTION_KIND,
            requestId: approvalCardId,
            status: 'pending',
            questions: [
              {
                header: 'Permission',
                question: 'Allow action?',
                options: [
                  { label: 'Allow once', decision: 'allow-once' },
                  { label: 'Deny', decision: 'refuse' },
                ],
              },
            ],
            answers: null,
            askedFor: [],
          }),
          createdAt: nowMs() + 25,
        })
        .run();

      resetCaptured();
      const approveRes = await driver.approve(approvalCardId, { json: true });
      expect(approveRes.code, approveRes.stderr).toBe(0);
      expect(routesOf()).toContain(
        `POST /api/teams/${teamId}/chief/threads/${mainThreadId}/questions/${approvalCardId}/answer`,
      );

      // 8. steer -> POST /api/teams/:id/chief/threads/:tid/messages/:mid/steer
      const runningStepId = newRecordId();
      const waitingStepId = newRecordId();
      const steerMsgId = newRecordId();
      const steerNow = nowMs() + 30;
      driver.server.db
        .insert(chiefMessage)
        .values({
          id: steerMsgId,
          threadId: mainThreadId,
          role: 'user',
          content: 'steer me',
          createdAt: steerNow,
        })
        .run();
      driver.server.db
        .insert(coordinatorInput)
        .values([
          {
            id: runningStepId,
            threadId: mainThreadId,
            stepId: runningStepId,
            kind: 'initial',
            ownerMessageIds: [],
            content: 'active turn',
            state: 'pending',
            attempt: 1,
            createdAt: steerNow - 5,
          },
          {
            id: waitingStepId,
            threadId: mainThreadId,
            stepId: waitingStepId,
            kind: 'initial',
            ownerMessageIds: [steerMsgId],
            content: 'steer me',
            state: 'pending',
            attempt: 1,
            createdAt: steerNow,
          },
        ])
        .run();
      driver.server.db
        .update(chiefThread)
        .set({ activeRun: { phase: 'chief', stepId: runningStepId, claimedAt: steerNow - 4 } })
        .where(eq(chiefThread.id, mainThreadId))
        .run();

      resetCaptured();
      const steerRes = await driver.steer(steerMsgId, { thread: mainThreadId, json: true });
      expect(steerRes.code, steerRes.stderr).toBe(0);
      expect(steerRes.json).toMatchObject({ ok: true, steered: true });
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `POST /api/teams/${teamId}/chief/threads/${mainThreadId}/messages/${steerMsgId}/steer`,
      ]);

      // 9. stop --chat -> POST /api/teams/:id/chief/threads/:tid/stop
      driver.server.db
        .update(chiefThread)
        .set({ activeRun: { phase: 'chief', stepId: runningStepId } })
        .where(eq(chiefThread.id, mainThreadId))
        .run();
      resetCaptured();
      const stopChatRes = await driver.stopChat({ thread: mainThreadId, json: true });
      expect(stopChatRes.code, stopChatRes.stderr).toBe(0);
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `POST /api/teams/${teamId}/chief/threads/${mainThreadId}/stop`,
      ]);

      // 10. memory ls -> GET /api/teams/:id/memories
      writeMemoryDocumentAtomic(
        { db: driver.server.db, dataDir },
        {
          scope: { teamId, projectId: null },
          relPath: 'memory/team-note.md',
          content: '# Team note\nKeep CLI aligned with UI.\n',
          actor: 'owner',
        },
      );
      writeMemoryDocumentAtomic(
        { db: driver.server.db, dataDir },
        {
          scope: { teamId, projectId },
          relPath: 'memory/project-note.md',
          content: '# Project note\nUse parity test.\n',
          actor: 'owner',
        },
      );

      resetCaptured();
      const memAll = await driver.memoryLs({ json: true });
      expect(memAll.code, memAll.stderr).toBe(0);
      expect((memAll.json as { memories: unknown[] }).memories.length).toBeGreaterThanOrEqual(2);
      expect(routesOf()).toEqual(['GET /api/instance', `GET /api/teams/${teamId}/memories`]);

      resetCaptured();
      const memProj = await driver.memoryLs({ project: projectId, json: true });
      expect(memProj.code, memProj.stderr).toBe(0);
      const projMemories = (memProj.json as { memories: Array<{ projectId: string | null }> })
        .memories;
      expect(projMemories.length).toBeGreaterThanOrEqual(1);
      expect(projMemories.every((m) => m.projectId === projectId)).toBe(true);
      expect(routesOf()).toEqual(['GET /api/instance', `GET /api/teams/${teamId}/memories`]);

      // 11. memory compaction -> GET /api/teams/:id/chief/threads/:tid/compactions/:cid
      const compactionId = `cmp_${newRecordId()}`;
      const cmpAt = nowMs() + 50;
      driver.server.db
        .insert(chiefMessage)
        .values([
          {
            id: newRecordId(),
            threadId: mainThreadId,
            role: 'user',
            content: 'Summarize our parity checklist',
            createdAt: cmpAt - 2,
          },
          {
            id: compactionId,
            threadId: mainThreadId,
            role: 'system',
            content: {
              kind: COMPACTION_ROW_KIND,
              firstKept: 'm1',
              entries: 3,
              boundaryAt: cmpAt,
              summary: {
                lead: 'Parity checklist compacted',
                decisions: ['Keep CLI routes identical to UI'],
                tasks: [],
                pending: [],
                narrative: [],
                clues: [],
                source: 'deterministic',
                generatedAt: cmpAt,
                startAt: cmpAt - 2,
                endAt: cmpAt - 1,
                messageCount: 1,
              },
            },
            createdAt: cmpAt,
          },
        ])
        .run();

      resetCaptured();
      const cmpRes = await driver.memoryCompaction(compactionId, {
        thread: mainThreadId,
        json: true,
      });
      expect(cmpRes.code, cmpRes.stderr).toBe(0);
      expect(cmpRes.json).toMatchObject({
        ok: true,
        threadId: mainThreadId,
        markerId: compactionId,
        empty: false,
      });
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `GET /api/teams/${teamId}/chief/threads/${mainThreadId}/compactions/${compactionId}`,
      ]);

      // 11. Auto-derived CLI commands from CAIRN_API_OPS (zero hand-coded CLI wrappers)
      const chiefHelp = await driver.exec(['chief', '--help']);
      expect(chiefHelp.code).toBe(0);
      expect(chiefHelp.stdout).toContain('flush-holding');
      expect(chiefHelp.stdout).toContain('btw');

      resetCaptured();
      const autoRecap = await driver.exec(['todos', 'recap', '--id', taskId, '--json']);
      expect(autoRecap.code, autoRecap.stderr).toBe(0);
      expect(routesOf()).toEqual([`GET /api/todos/${taskId}/recap`]);

      resetCaptured();
      const autoFlush = await driver.exec([
        'chief',
        'flush-holding',
        '--thread',
        mainThreadId,
        '--json',
      ]);
      expect(autoFlush.code, autoFlush.stderr).toBe(0);
      expect(routesOf()).toEqual([
        'GET /api/instance',
        `POST /api/teams/${teamId}/chief/threads/${mainThreadId}/holding-updates/flush`,
      ]);

      resetCaptured();
      const autoMems = await driver.exec(['memories', 'ls', '--json']);
      expect(autoMems.code, autoMems.stderr).toBe(0);
      expect(routesOf()).toEqual(['GET /api/instance', `GET /api/teams/${teamId}/memories`]);
    } finally {
      unsubMachine();
    }
  });
});
