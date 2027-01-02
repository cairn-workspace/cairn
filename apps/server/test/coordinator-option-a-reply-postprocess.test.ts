import { join } from 'node:path';
import type { InstallationSnapshot, RawEvent, Runtime } from '@cairn/oar-runtime';
import {
  liveQuickReplies,
  REPLIES_TAIL_CLOSE,
  REPLIES_TAIL_OPEN,
  REPLY_UI_VS_HTML_PROMPT,
} from '@cairn/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  MARKED_SENTENCE_PROMPT,
  SUGGESTED_REPLIES_PROMPT,
  TURN_CLOSING_PROMPT,
} from '../src/prompts/coordinator.js';
import { createReplyToOwnerTool } from '../src/runtime/coordinator/communication-tools.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { enqueueChiefStep } from '../src/runtime/coordinator/steps.js';
import { readTurnOutcome, recordTurnOutcome } from '../src/runtime/coordinator/turn-outcome.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { seedRoute } from './helpers.js';

registerChiefHarness();

type AssistantEvent =
  { kind: 'text_delta'; text: string } | { kind: 'turn_ended'; outcome: { kind: 'completed' } };

const say = (text: string): AssistantEvent[] =>
  [...text].map((char) => ({ kind: 'text_delta', text: char }));
const ended = (): AssistantEvent => ({ kind: 'turn_ended', outcome: { kind: 'completed' } });

function makeCoordinator(
  turns: Array<{ events?: AssistantEvent[]; onPrompt?: () => Promise<void> | void }>,
) {
  seedRoute(H.s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-neon' });
  let opened = 0;
  const base = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...base,
    id: 'antigravity',
    async installation(): Promise<InstallationSnapshot> {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session() {
      const id = `native-opt-a-${++opened}`;
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const accepted = () => {
        const s = seq++;
        return {
          kind: 'accepted' as const,
          inputId: `fake-input-${s}`,
          seq: s,
          requestId: `fake-req-${s}`,
          request: {
            kind: 'request' as const,
            id: `fake-req-${s}`,
            seq: s,
            receivedAt: Date.now(),
            sessionId: id,
            agentPath: [] as readonly string[],
            direction: 'toRuntime' as const,
            body: { kind: 'native' as const, type: 'control', native: {} },
          },
          response: {
            kind: 'response' as const,
            requestId: `fake-req-${s}`,
            seq: s,
            receivedAt: Date.now(),
            sessionId: id,
            agentPath: [] as readonly string[],
            body: { kind: 'answered' as const, native: {} },
          },
        };
      };
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq });
      return {
        id,
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: false,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        events() {
          return () => {};
        },
        async prompt() {
          const turn = turns.shift() ?? { events: [ended()] };
          if (turn.onPrompt) await turn.onPrompt();
          const events = turn.events ?? [ended()];
          queueMicrotask(() => {
            for (const o of observers) {
              o({
                kind: 'frame',
                seq: seq++,
                receivedAt: Date.now(),
                sessionId: id,
                agentPath: [],
                body: { type: 'assistant', native: {}, events },
              });
            }
          });
          return accepted();
        },
        async queue() {
          return accepted();
        },
        async deliver() {
          return { landed: 'queued' as const, inputId: 'x', result: accepted() };
        },
        async steerOrQueue() {
          return { landed: 'queued' as const, result: accepted() };
        },
        async abort() {
          return accepted();
        },
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq,
        }),
        contextUsage: queryNull,
        status: () => ({ value: { kind: 'idle' as const }, freshness: 'live' as const, seq }),
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose() {},
      };
    },
  };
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
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime } }),
    tickMs: 60_000,
  });
}

const threadRows = () =>
  H.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, H.threadId))
    .orderBy(asc(chiefMessage.createdAt))
    .all();

const textOf = (row: ReturnType<typeof threadRows>[number] | undefined): string => {
  if (!row) return '';
  const parsed: unknown = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
  if (!Array.isArray(parsed)) return String(row.content);
  return parsed
    .filter(
      (b): b is { type: string; text: string } =>
        typeof b === 'object' && b !== null && 'text' in b,
    )
    .map((b) => b.text)
    .join('');
};

describe('Option A static prompt-consistency contract (#8604)', () => {
  test('coordinator prompts do not contradict or mutually disable each other', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toMatch(/never bare text/i);
    expect(TURN_CLOSING_PROMPT).not.toMatch(/End EVERY turn/i);
    expect(TURN_CLOSING_PROMPT).not.toMatch(/never bare prose alone/i);
    expect(TURN_CLOSING_PROMPT).toContain('To an owner message, answer in prose');
    expect(TURN_CLOSING_PROMPT).toMatch(/reply_to_owner/);
    expect(TURN_CLOSING_PROMPT).toMatch(/no_action_needed/);
    expect(SUGGESTED_REPLIES_PROMPT).not.toMatch(/never bare text alone/i);
    expect(SUGGESTED_REPLIES_PROMPT).not.toMatch(/all `reply_to_owner`/i);
    expect(SUGGESTED_REPLIES_PROMPT).toContain(REPLIES_TAIL_OPEN);
    expect(SUGGESTED_REPLIES_PROMPT).toContain(REPLIES_TAIL_CLOSE);
    expect(REPLY_UI_VS_HTML_PROMPT.length).toBeGreaterThan(20);
    expect(MARKED_SENTENCE_PROMPT).toContain('<mark>');
  });
});

describe('Option A shared user/wake reply post-processing (#8604)', () => {
  test('direct user turn preserves <mark>, widget, and persists quick_replies', async () => {
    const coordinator = makeCoordinator([
      {
        events: [
          ...say(
            'CodeMode 把多步工具调用压缩成脚本。<mark>建议先从高频组合工具试用。</mark>\n\n```widget\n<Card title="CodeMode"><Steps /></Card>\n```\n<replies>["看真实示例","对比普通工具调用"]</replies>',
          ),
          ended(),
        ],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '解释下 codemode',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();
    const rows = threadRows();
    const assistant = rows.find((r) => r.role === 'assistant');
    expect(textOf(assistant)).toContain('<mark>建议先从高频组合工具试用。</mark>');
    expect(textOf(assistant)).toContain('<Card title="CodeMode"><Steps /></Card>');
    expect(textOf(assistant)).not.toContain('<replies>');
    expect(liveQuickReplies(rows, { running: false })).toEqual(['看真实示例', '对比普通工具调用']);
  });

  test('reply_to_owner wake turn preserves <mark>, widget, and persists quick_replies from tail and suggestedReplies arg', async () => {
    let wake1 = '';
    let wake2 = '';
    const invokeReply = (turnId: string, args: Record<string, unknown>) =>
      createReplyToOwnerTool({
        resolveTurn: () => ({ turnId, threadId: H.threadId }),
        record: (input) => recordTurnOutcome({ db: H.s.db, ...input }),
      }).invoke(args);
    const coordinator = makeCoordinator([
      { events: [...say('收到，完成后通知你。'), ended()] },
      {
        onPrompt: async () => {
          await invokeReply(wake1, {
            text: '构建已完成。<mark>可以现在合并到主干。</mark>\n\n```widget\n<Card title="Build OK" />\n```\n<replies>["查看改动详情","看测试报告"]</replies>',
          });
        },
        events: [ended()],
      },
      {
        onPrompt: async () => {
          await invokeReply(wake2, {
            text: '回归验证已通过。<mark>可以发布到预发环境。</mark>',
            suggestedReplies: ['继续下一阶段', '先看变更清单'],
          });
        },
        events: [ended()],
      },
    ]);
    sendChiefMessage({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.teamId, {
      threadId: H.threadId,
      content: '先盯一下构建任务',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();

    wake1 = enqueueChiefStep({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.threadId, {
      prompt: 'Task finished.',
      ownerMessageIds: [],
      trigger: 'settle',
      provenance: 'runtime_fact',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    expect(readTurnOutcome(H.s.db, wake1)?.text).not.toContain('<replies>');
    const rows1 = threadRows();
    const wake1Msg = rows1.filter((r) => r.role === 'assistant').at(-1);
    expect(textOf(wake1Msg)).toContain('<mark>可以现在合并到主干。</mark>');
    expect(textOf(wake1Msg)).toContain('<Card title="Build OK" />');
    expect(textOf(wake1Msg)).not.toContain('<replies>');
    expect(liveQuickReplies(rows1, { running: false })).toEqual(['查看改动详情', '看测试报告']);

    wake2 = enqueueChiefStep({ db: H.s.db, hub: H.s.hub, user: H.s.user }, H.threadId, {
      prompt: 'Regression passed.',
      ownerMessageIds: [],
      trigger: 'settle',
      provenance: 'runtime_fact',
    });
    coordinator.wake(H.threadId);
    await coordinator.idle();
    await coordinator.close();
    expect(liveQuickReplies(threadRows(), { running: false })).toEqual([
      '继续下一阶段',
      '先看变更清单',
    ]);
  });
});
