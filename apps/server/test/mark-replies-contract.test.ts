import { join } from 'node:path';
import type { Runtime } from '@cairn/oar-runtime';
import {
  ASK_USER_QUESTION_KIND,
  liveQuickReplies,
  OAR_QUESTION_SESSION_PREFIX,
} from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { chiefMessage, todo } from '../src/db/schema.js';
import { createReplyToOwnerTool } from '../src/runtime/coordinator/communication-tools.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { enqueueChiefStep } from '../src/runtime/coordinator/steps.js';
import { recordTurnOutcome } from '../src/runtime/coordinator/turn-outcome.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { FAKE_ACCEPTED, makeFakeRuntime, makeFakeSession } from './fake-oar-session.js';
import { seedRoute } from './helpers.js';

registerChiefHarness();

const say = (text: string) => [...text].map((char) => ({ kind: 'text_delta', text: char }));
const ended = () => ({ kind: 'turn_ended', outcome: { kind: 'completed' } });

function textOf(row: { content: unknown } | undefined): string {
  if (!row) return '';
  if (typeof row.content === 'string') return row.content;
  if (Array.isArray(row.content)) {
    return row.content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text: unknown }).text)
          : '',
      )
      .join('');
  }
  return '';
}

function makeCoordinator(
  turns: Array<{ events: object[]; onPrompt?: () => Promise<void> | void }>,
  warn?: (obj: Record<string, unknown>, msg: string) => void,
) {
  seedRoute(H.s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-neon' });
  let opened = 0;
  const runtime: Runtime = makeFakeRuntime(
    {
      id: 'antigravity',
      async session() {
        opened += 1;
        const id = `native-mark-replies-${opened}`;
        const observers = new Set<(record: never) => void>();
        let seq = 0;
        return makeFakeSession({
          id,
          rawEvents(observer) {
            observers.add(observer);
            return () => observers.delete(observer);
          },
          async prompt() {
            const turn = turns.shift() ?? { events: [ended()] };
            if (turn.onPrompt) await turn.onPrompt();
            queueMicrotask(() => {
              for (const observer of observers) {
                observer({
                  kind: 'frame',
                  seq: seq++,
                  receivedAt: Date.now(),
                  sessionId: id,
                  agentPath: [],
                  body: { type: 'assistant', events: turn.events },
                } as never);
              }
            });
            return FAKE_ACCEPTED;
          },
        });
      },
    },
    { baseId: 'pi' },
  );

  return startCoordinator({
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
    logger: { info: () => {}, warn: warn ?? (() => {}), error: () => {} },
    oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime } }),
    tickMs: 60_000,
  });
}

function threadRows() {
  return H.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, H.threadId))
    .orderBy(asc(chiefMessage.createdAt))
    .all();
}

describe('single atomic <mark> <-> <replies> contract', () => {
  test('case 1: escaped mark and escaped replies normalize and persist together', async () => {
    const coordinator = makeCoordinator([
      {
        events: [
          ...say(
            '已定位根因。\n\n\\<mark>要不要派单把“PR 监听加定时兜底 + 状态真实显示”从代码层做掉？\\</mark>\n\n\\<replies>["派单一起改掉","先只修 Watch 兜底"]\\</replies>',
          ),
          ended(),
        ],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '核对定时轮询和样式',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();

    const rows = threadRows();
    const reply = textOf(rows.filter((r) => r.role === 'assistant').at(-1));
    expect(reply).toContain(
      '<mark>要不要派单把“PR 监听加定时兜底 + 状态真实显示”从代码层做掉？</mark>',
    );
    expect(reply).not.toContain('<replies>');
    expect(reply).not.toContain('\\<replies>');
    expect(reply).not.toContain('\\');
    expect(liveQuickReplies(rows, { running: false })).toEqual([
      '派单一起改掉',
      '先只修 Watch 兜底',
    ]);
  });

  test('case 2: <mark> without <replies> strips <mark> and still logs omitted_by_model', async () => {
    const warn = vi.fn();
    const coordinator = makeCoordinator(
      [
        {
          events: [...say('已确认问题根因。\n\n<mark>要不要派单？</mark>'), ended()],
        },
      ],
      warn,
    );
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '帮我查原因',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();

    const rows = threadRows();
    const reply = textOf(rows.filter((r) => r.role === 'assistant').at(-1));
    expect(reply).toContain('要不要派单？');
    expect(reply).not.toContain('<mark>');
    expect(reply).not.toContain('</mark>');
    expect(liveQuickReplies(rows, { running: false })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'omitted_by_model' }),
      'coordinator suggested replies omitted by model',
    );
  });

  test('case 3: <mark> with all replies rejected by safety filter strips <mark>', async () => {
    const coordinator = makeCoordinator([
      {
        events: [
          ...say('查完了。\n\n<mark>要不要派单？</mark>\n\n<replies>["清空数据库"]</replies>'),
          ended(),
        ],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '查一下数据表',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();

    const rows = threadRows();
    const reply = textOf(rows.filter((r) => r.role === 'assistant').at(-1));
    expect(reply).not.toContain('<mark>');
    expect(reply).not.toContain('</mark>');
    expect(liveQuickReplies(rows, { running: false })).toEqual([]);
  });

  test('case 4: referenced needs_input task WITH open ask_user card suppresses replies AND strips <mark>', async () => {
    const now = Date.now();
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-ni-open',
        seqNum: 910,
        teamId: H.s.team.id,
        title: 'Needs input open',
        spec: 'Needs input open',
        phase: 'needs_input',
        phaseAt: now,
        latestBuildId: 'sess-ni-open',
      })
      .run();
    H.s.db
      .insert(chiefMessage)
      .values({
        id: `${OAR_QUESTION_SESSION_PREFIX}req-open-1`,
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'req-open-1',
          status: 'pending',
          todoId: 'todo-ni-open',
          askedFor: [`${OAR_QUESTION_SESSION_PREFIX}sess-ni-open`],
          answers: null,
          questions: [
            {
              question: 'Pick one?',
              header: 'Choice',
              options: [
                { label: 'A', description: 'A' },
                { label: 'B', description: 'B' },
              ],
            },
          ],
        }),
        createdAt: now - 10_000,
      })
      .run();

    const coordinator = makeCoordinator([
      {
        events: [
          ...say(
            '任务 [Needs input open](todo:todo-ni-open) 等你拍板。<mark>先看哪项？</mark>\n\n<replies>["看 A","看 B"]</replies>',
          ),
          ended(),
        ],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '这个任务怎么样了',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();

    const rows = threadRows();
    const reply = textOf(rows.filter((r) => r.role === 'assistant').at(-1));
    expect(reply).not.toContain('<mark>');
    expect(liveQuickReplies(rows, { running: false })).toEqual([]);
  });

  test('case 5: referenced needs_input task WITHOUT open ask_user card keeps BOTH <mark> and replies', async () => {
    const now = Date.now();
    H.s.db
      .insert(todo)
      .values({
        id: 'todo-ni-nocard',
        seqNum: 911,
        teamId: H.s.team.id,
        title: 'Needs input no card',
        spec: 'Needs input no card',
        phase: 'needs_input',
        phaseAt: now,
        latestBuildId: 'sess-ni-nocard',
      })
      .run();

    const coordinator = makeCoordinator([
      {
        events: [
          ...say(
            '任务 [Needs input no card](todo:todo-ni-nocard) 待确认。<mark>要不要我继续跟进？</mark>\n\n<replies>["查看任务详情","先跳过这个"]</replies>',
          ),
          ended(),
        ],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '汇报进度',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();

    const rows = threadRows();
    const reply = textOf(rows.filter((r) => r.role === 'assistant').at(-1));
    expect(reply).toContain('<mark>要不要我继续跟进？</mark>');
    expect(liveQuickReplies(rows, { running: false })).toEqual(['查看任务详情', '先跳过这个']);
  });

  test('case 6: reply_to_owner wake keeps <mark> with suggestedReplies and strips <mark> without replies', async () => {
    let wake1 = '';
    let wake2 = '';
    const invokeReply = (turnId: string, args: Record<string, unknown>) =>
      createReplyToOwnerTool({
        resolveTurn: () => ({ turnId, threadId: H.threadId }),
        record: (input) => recordTurnOutcome({ db: H.s.db, ...input }),
      }).invoke(args);
    const coordinator = makeCoordinator([
      { events: [...say('收到。'), ended()] },
      {
        onPrompt: async () => {
          await invokeReply(wake1, {
            text: '构建绿了。<mark>要不要现在合入？</mark>',
            suggestedReplies: ['继续合并', '先看测试'],
          });
        },
        events: [ended()],
      },
      {
        onPrompt: async () => {
          await invokeReply(wake2, {
            text: '检查完了。<mark>要不要继续？</mark>',
          });
        },
        events: [ended()],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '盯构建',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();

    wake1 = enqueueChiefStep({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.threadId, {
      prompt: 'Build green.',
      ownerMessageIds: [],
      trigger: 'settle',
      provenance: 'runtime_fact',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    const rows1 = threadRows();
    expect(textOf(rows1.filter((r) => r.role === 'assistant').at(-1))).toContain(
      '<mark>要不要现在合入？</mark>',
    );
    expect(liveQuickReplies(rows1, { running: false })).toEqual(['继续合并', '先看测试']);

    wake2 = enqueueChiefStep({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.threadId, {
      prompt: 'Check finished.',
      ownerMessageIds: [],
      trigger: 'settle',
      provenance: 'runtime_fact',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();
    const rows2 = threadRows();
    expect(textOf(rows2.filter((r) => r.role === 'assistant').at(-1))).not.toContain('<mark>');
    expect(liveQuickReplies(rows2, { running: false })).toEqual([]);
  });

  test('case 7: non-marked substantive reply with <replies> still persists quick replies', async () => {
    const coordinator = makeCoordinator([
      {
        events: [
          ...say(
            '两个方案的对比结果已经整理好了。\n\n<replies>["看详细数据","就按方案一"]</replies>',
          ),
          ended(),
        ],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '对比方案',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();

    const rows = threadRows();
    expect(liveQuickReplies(rows, { running: false })).toEqual(['看详细数据', '就按方案一']);
  });
});
