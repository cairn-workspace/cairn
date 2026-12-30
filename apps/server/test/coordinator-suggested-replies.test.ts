import { join } from 'node:path';
import type { InstallationSnapshot, Runtime } from '@cairn/oar-runtime';
import {
  ASK_USER_QUESTION_KIND,
  CHIEF_MODEL_RESTORED_KIND,
  CHIEF_TURN_MACHINE_KIND,
  liveQuickReplies,
} from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import { SUGGESTED_REPLIES_PROMPT } from '../src/prompts/coordinator.js';
import { storeQuickReplies } from '../src/services/coordinator/coordinator-quick-replies.js';
import { repliesInOwnerLanguage } from '../src/services/coordinator/coordinator-steps.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { sendChiefMessage } from '../src/services/coordinator/service.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { seedRoute } from './helpers.js';

registerChiefHarness();

const say = (text: string) => [...text].map((char) => ({ kind: 'text_delta', text: char }));
const call = (tool: string) => [
  { kind: 'tool_call_started', callId: tool, tool },
  { kind: 'tool_call_ended', callId: tool, result: 'ok' },
];
const ended = (kind = 'completed') => ({ kind: 'turn_ended', outcome: { kind } });

function scriptedRuntime(turns: object[][]): Runtime {
  let opened = 0;
  return {
    ...createCoordinatorRuntimeRegistry().get('pi'),
    id: 'antigravity',
    async installation(): Promise<InstallationSnapshot> {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session() {
      opened += 1;
      const id = `native-${opened}`;
      const observers = new Set<(record: object) => void>();
      let seq = 0;
      return {
        id,
        rawEvents(observer: (record: object) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt() {
          const events = turns.shift() ?? [];
          queueMicrotask(() => {
            for (const observer of observers) {
              observer({
                kind: 'frame',
                seq: seq++,
                receivedAt: Date.now(),
                sessionId: id,
                agentPath: [],
                body: { type: 'assistant', events },
              });
            }
          });
          return { kind: 'accepted' };
        },
        async deliver() {
          return { landed: 'queued', inputId: 'x', result: { kind: 'accepted' } };
        },
        async abort() {
          return { kind: 'accepted' };
        },
        async dispose() {},
      };
    },
  } as unknown as Runtime;
}

async function runTurn(
  events: object[],
  options?: { warn?: (obj: Record<string, unknown>, msg: string) => void },
) {
  seedRoute(H.s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-neon' });
  const sent: object[] = [];
  const stop = H.s.convHub.subscribe(H.threadId, {
    nextSeq: () => 1,
    send: async (payload: object) => {
      sent.push(payload);
    },
  });
  const coordinator = startCoordinator({
    machine: {
      db: H.s.db,
      box: H.s.secretBox,
      hub: H.s.hub,
      convHub: H.s.convHub,
      user: H.s.user,
      machineHub: H.s.machineHub,
      reposDir: H.s.reposDir,
      attachmentsDir: H.s.attachmentsDir,
      skillsDir: H.s.skillsDir,
      dataDir: H.s.dataDir,
    },
    storageDir: join(H.s.dataDir, 'coordinator'),
    logger: { info: () => {}, warn: options?.warn ?? (() => {}), error: () => {} },
    oarRegistry: createCoordinatorRuntimeRegistry({
      overrides: { antigravity: scriptedRuntime([events]) },
    }),
    tickMs: 60_000,
  });
  sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
    threadId: H.threadId,
    content: '帮我比较两个方案',
  });
  coordinator.wake(H.threadId);
  await coordinator.idle();
  stop();
  await coordinator.close();
  const rows = H.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, H.threadId))
    .orderBy(asc(chiefMessage.createdAt))
    .all();
  return {
    rows,
    sent: JSON.stringify(sent),
    answers: rows.filter((row) => row.role === 'assistant').map((row) => row.content),
    replies: liveQuickReplies(rows, { running: false }),
  };
}

describe('suggested replies at the end of a Coordinator answer', () => {
  test('a subscription model gets buttons in the turn that wrote the answer', async () => {
    const turn = await runTurn([
      ...say('方案一更稳。\n\n<replies>["就用方案一","先列出风险"]</replies>'),
      ended(),
    ]);
    expect(turn.answers).toEqual([[{ type: 'text', text: '方案一更稳。' }]]);
    expect(turn.replies).toEqual(['就用方案一', '先列出风险']);
    expect(turn.sent).not.toContain('<repl');
    expect(turn.sent).toContain('quick-replies-');
  });

  test('work after the line keeps the text and forgets those replies', async () => {
    const turn = await runTurn([
      ...say('我先查一下。<replies>["继续"]</replies>'),
      ...call('mcp__cairn__list_tasks'),
      ...say('没有在跑的任务。'),
      ended(),
    ]);
    expect(turn.answers).toEqual([
      [{ type: 'text', text: '我先查一下。' }],
      [{ type: 'text', text: '没有在跑的任务。' }],
    ]);
    expect(turn.replies).toEqual([]);
  });

  test('an answer without the line, or a stopped turn, stores none', async () => {
    expect((await runTurn([...say('你好。'), ended()])).replies).toEqual([]);
    const stopped = await runTurn([...say('方案。<replies>["继续"]</replies>'), ended('aborted')]);
    expect(stopped.replies).toEqual([]);
    expect(stopped.sent).not.toContain('<repl');
  });

  test('the rule sits in the static prefix of the system prompt of every conversation', async () => {
    const prompt = await defaultAppendSystemPromptLoader(H.s.db)({
      teamId: H.teamId,
      threadId: H.threadId,
      projectId: null,
      cwd: '/',
    } as never);
    expect(prompt).toContain(SUGGESTED_REPLIES_PROMPT);
  });

  test('an older unrelated pending ask_user card does not suppress suggested replies on a later turn', async () => {
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'ask-old-pending',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          status: 'pending',
          questions: [
            {
              question: 'Merge PR #100?',
              header: 'PR',
              options: [
                { label: 'Merge', description: 'Merge now' },
                { label: 'Wait', description: 'Wait' },
              ],
            },
          ],
        }),
        createdAt: Date.now() - 60_000,
      })
      .run();

    const turn = await runTurn([
      ...say(
        '<mark>你希望我先走方案一还是方案二？</mark>\n\n<replies>["先走方案一","先走方案二"]</replies>',
      ),
      ended(),
    ]);
    expect(turn.replies).toEqual(['先走方案一', '先走方案二']);
  });

  test('background thread-report, turn-machine, and model-restored system rows do not wipe out live replies', async () => {
    const turn = await runTurn([
      ...say('方案一更稳。\n\n<replies>["就用方案一","先列出风险"]</replies>'),
      ended(),
    ]);
    const now = Date.now() + 1000;
    const extraRows = [
      ...turn.rows,
      {
        id: 'thread-report-bg',
        role: 'system' as const,
        content: JSON.stringify({
          kind: 'thread-report',
          stepId: 'bg-1',
          todoId: 'todo-1',
          title: 'Background worker',
          phase: 'done',
        }),
        createdAt: now,
      },
      {
        id: 'turn-machine-bg',
        role: 'system' as const,
        content: JSON.stringify({
          kind: CHIEF_TURN_MACHINE_KIND,
          stepId: 'bg-1',
          machineId: 'm1',
          machineName: 'dev',
        }),
        createdAt: now + 1,
      },
      {
        id: 'model-restored-bg',
        role: 'system' as const,
        content: JSON.stringify({
          kind: CHIEF_MODEL_RESTORED_KIND,
          from: 'a/b',
          to: 'c/d',
          stepId: 'bg-1',
        }),
        createdAt: now + 2,
      },
    ];
    expect(liveQuickReplies(extraRows, { running: false })).toEqual(['就用方案一', '先列出风险']);
  });

  test('storeQuickReplies honors minCreatedAt so steered turns sort quick replies after bumped reply rows', () => {
    const bumpedAt = Date.now() + 60_000;
    const saved = storeQuickReplies({ db: H.s.db }, H.threadId, 'step-steer-ts', ['继续'], {
      minCreatedAt: bumpedAt,
    });
    expect(saved).toEqual(['继续']);
    const row = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'quick-replies-step-steer-ts'))
      .get();
    expect(row?.createdAt).toBeGreaterThanOrEqual(bumpedAt);
  });

  test('repliesInOwnerLanguage keeps Chinese replies for mixed-language technical messages and short English follow-ups', () => {
    const now = Date.now();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'u-mixed-1',
        threadId: H.threadId,
        role: 'user',
        origin: 'user',
        content: '看一下 PR #7848 的 CI status 和 vitest-light failure log 详情',
        createdAt: now,
      })
      .run();
    expect(repliesInOwnerLanguage(H.s.db, H.threadId, ['继续排查', 'Run tests'])).toEqual([
      '继续排查',
    ]);

    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'u-short-en-2',
        threadId: H.threadId,
        role: 'user',
        origin: 'user',
        content: 'ok',
        createdAt: now + 1000,
      })
      .run();
    expect(repliesInOwnerLanguage(H.s.db, H.threadId, ['继续排查', 'Run tests'])).toEqual([
      '继续排查',
    ]);
  });

  test('preserves reversible archive quick replies end-to-end and logs structured omission metrics', async () => {
    const warn = vi.fn();
    const archivedTurn = await runTurn(
      [
        ...say(
          '已帮你确认当前任务状态。\n\n<replies>["把已完成的任务归档","看看剩余任务"]</replies>',
        ),
        ended(),
      ],
      { warn },
    );
    expect(archivedTurn.replies).toEqual(['把已完成的任务归档', '看看剩余任务']);

    const omittedTurn = await runTurn(
      [...say('这两个任务已经全部处理完，接下来可以继续推进发布。'), ended()],
      { warn },
    );
    expect(omittedTurn.replies).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: H.threadId,
        reason: 'omitted_by_model',
        omittedCount: expect.any(Number),
      }),
      'coordinator suggested replies omitted by model',
    );
  });

  test('logs a structured warning when all suggested replies are dropped by filtering', async () => {
    const warn = vi.fn();
    const turn = await runTurn(
      [...say('需要确认是否删除。\n\n<replies>["删除生产库","发给 [名字]"]</replies>'), ended()],
      { warn },
    );
    expect(turn.replies).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: H.threadId,
        rawCount: 2,
      }),
      'coordinator suggested replies dropped after filtering',
    );
  });
});
