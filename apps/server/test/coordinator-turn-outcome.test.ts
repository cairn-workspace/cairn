import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_ACTION_REASONS } from '@cairn/oar-runtime';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { coordinatorTurnOutcome } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { isStrictNoop } from '../src/lib/noop.js';
import { TURN_CLOSING_PROMPT } from '../src/prompts/coordinator.js';
import { formatWakeFactText } from '../src/prompts/coordinator-wakes.js';
import { handBackInstruction } from '../src/prompts/worker.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  createNoActionNeededTool,
  createReplyToOwnerTool,
} from '../src/runtime/coordinator/communication-tools.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { formatTurnPrompt } from '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.js';
import { searchCoordinatorHistory } from '../src/runtime/coordinator/thread-search-index.js';
import {
  FAILURE_WAKE_FALLBACK_NOTICE,
  planOwnerTurnDelivery,
  readTurnOutcome,
  readTurnOutcomeKind,
  recordAbsentTurnOutcome,
  recordTurnOutcome,
} from '../src/runtime/coordinator/turn-outcome.js';
import { formatCoordinatorWakeSnapshot } from '../src/state/schedules/wake-state-snapshot.js';
import { bootServer } from './helpers.js';

describe('coordinator turn outcome and closing tools (#7972)', () => {
  const disposables: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  function boot() {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    return s;
  }

  function mountedTools(s: ReturnType<typeof bootServer>, turnId = 'turn-test-1') {
    return buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-outcome-test-session',
      threadId: 'thread-outcome-test',
      turnId: () => turnId,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
  }

  test('OAR Coordinator mounts reply_to_owner and no_action_needed, and retires notify_owner', () => {
    const s = boot();
    const tools = mountedTools(s);
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('reply_to_owner');
    expect(names).toContain('no_action_needed');
    expect(names).not.toContain('notify_owner');
    expect(tools.find((tool) => tool.name === 'reply_to_owner')?.alwaysLoad).toBe(true);
    expect(tools.find((tool) => tool.name === 'no_action_needed')?.alwaysLoad).toBe(true);
  });

  test('reply_to_owner and no_action_needed write structured outcomes without blocking on missing evidence', async () => {
    const s = boot();
    const replyTool = mountedTools(s, 'turn-reply-a').find((t) => t.name === 'reply_to_owner');
    const silentTool = mountedTools(s, 'turn-silent-a').find((t) => t.name === 'no_action_needed');

    const replyResult = (await replyTool?.invoke({ text: '支付接口的回归已经跑完。' })) as {
      recorded: boolean;
      kind: string;
      verificationState: string;
      guidance?: string;
    };
    expect(replyResult.recorded).toBe(true);
    expect(replyResult.kind).toBe('reply');
    expect(replyResult.verificationState).toBe('reported');
    expect(replyResult.guidance).toBeTruthy();
    expect(readTurnOutcomeKind(s.db, 'turn-reply-a')).toBe('reply');

    const silentResult = (await silentTool?.invoke({ reason: 'nothing_new' })) as {
      recorded: boolean;
      kind: string;
      reason: string;
    };
    expect(silentResult).toMatchObject({
      recorded: true,
      kind: 'no_action',
      reason: 'nothing_new',
    });
    expect(readTurnOutcomeKind(s.db, 'turn-silent-a')).toBe('no_action');

    for (const reason of NO_ACTION_REASONS) {
      const tid = `turn-reason-${reason}`;
      const out = (await mountedTools(s, tid)
        .find((t) => t.name === 'no_action_needed')
        ?.invoke({ reason, evidence: ['probe: exit 0'] })) as { recorded: boolean };
      expect(out.recorded).toBe(true);
      const row = s.db
        .select()
        .from(coordinatorTurnOutcome)
        .where(eq(coordinatorTurnOutcome.turnId, tid))
        .get();
      expect(row?.reason).toBe(reason);
      expect(row?.verificationState).toBe('evidence_attached');
    }
  });

  test('enforces same-turn closing mutex, idempotent retry, and parameter validation', async () => {
    const s = boot();
    const replyTool = mountedTools(s, 'turn-mutex-1').find(
      (tool) => tool.name === 'reply_to_owner',
    );
    const silentTool = mountedTools(s, 'turn-mutex-1').find(
      (tool) => tool.name === 'no_action_needed',
    );

    await expect(Promise.resolve().then(() => replyTool?.invoke({ text: '' }))).rejects.toThrow(
      /non-empty text/,
    );
    await expect(
      Promise.resolve().then(() => silentTool?.invoke({ reason: 'lazy' })),
    ).rejects.toThrow(/reason/);
    expect(readTurnOutcomeKind(s.db, 'turn-mutex-1')).toBeNull();

    await replyTool?.invoke({ text: '结论一' });
    await expect(silentTool?.invoke({ reason: 'nothing_new' })).rejects.toThrow(/already closed/i);
    await expect(replyTool?.invoke({ text: '结论二' })).rejects.toThrow(/already closed/i);

    const retry = (await replyTool?.invoke({ text: '结论一' })) as {
      recorded: boolean;
      duplicate: boolean;
    };
    expect(retry.recorded).toBe(false);
    expect(retry.duplicate).toBe(true);
    expect(s.db.select().from(coordinatorTurnOutcome).all()).toHaveLength(1);

    const reverseSilent = mountedTools(s, 'turn-mutex-2').find(
      (tool) => tool.name === 'no_action_needed',
    );
    const reverseReply = mountedTools(s, 'turn-mutex-2').find(
      (tool) => tool.name === 'reply_to_owner',
    );
    await reverseSilent?.invoke({ reason: 'internal_only' });
    await expect(reverseReply?.invoke({ text: '迟到的回复' })).rejects.toThrow(/already closed/i);
    expect(readTurnOutcomeKind(s.db, 'turn-mutex-2')).toBe('no_action');

    const factoryTool = createReplyToOwnerTool({
      resolveTurn: () => ({ turnId: null, threadId: null }),
      record: () => ({}),
    });
    const silentFactoryTool = createNoActionNeededTool({
      resolveTurn: () => ({ turnId: null, threadId: null }),
      record: () => ({}),
    });
    await expect(Promise.resolve().then(() => factoryTool.invoke({ text: 'hi' }))).rejects.toThrow(
      /turn context/,
    );
    await expect(
      Promise.resolve().then(() => silentFactoryTool.invoke({ reason: 'nothing_new' })),
    ).rejects.toThrow(/turn context/);
  });

  test('readTurnOutcomeKind reads live SQLite without stale process cache', () => {
    const s = boot();
    s.db
      .insert(coordinatorTurnOutcome)
      .values({
        turnId: 'turn-cache-check',
        threadId: 'thread-cache',
        kind: 'no_action',
        reason: 'internal_only',
        createdAt: 1,
      })
      .run();
    expect(readTurnOutcomeKind(s.db, 'turn-cache-check')).toBe('no_action');
    s.db
      .update(coordinatorTurnOutcome)
      .set({ kind: 'reply', text: '更新后的回复' })
      .where(eq(coordinatorTurnOutcome.turnId, 'turn-cache-check'))
      .run();
    expect(readTurnOutcomeKind(s.db, 'turn-cache-check')).toBe('reply');
  });

  test('OAR wake prompts instruct closing tools instead of <noop/> or notify_owner', () => {
    const snapshot = formatCoordinatorWakeSnapshot({
      digest: 'abcdef0123456789',
      tasks: [],
      machines: [],
    });
    expect(snapshot).toContain('reply_to_owner');
    expect(snapshot).toContain('no_action_needed');
    expect(snapshot).toContain('silent by default');
    expect(snapshot).not.toContain('notify_owner');
    const s = bootServer();
    disposables.push(() => s.dispose());
    const autoTool = mountedTools(s, 'turn-auto-desc').find((t) => t.name === 'automations');
    expect(autoTool?.description ?? '').not.toContain('<noop/>');

    const failedFact = formatWakeFactText({
      kind: 'failed',
      ref: 'task-1',
      todoId: 'task-1',
      headlineToken: 'failed',
      ownerShapedDeliverableRule: '',
      errorMessage: 'timeout',
    });
    expect(failedFact).toContain('no_action_needed');
    expect(failedFact).not.toContain('<noop/>');

    const settleFact = formatWakeFactText({
      kind: 'settle',
      ref: 'task-2',
      todoId: 'task-2',
      headlineToken: 'finished',
      ownerShapedDeliverableRule: '',
      errorMessage: null,
    });
    expect(settleFact).toContain('reply_to_owner');
    expect(settleFact).not.toContain('Your reply goes into the conversation');
    expect(settleFact).not.toContain('end the turn without a message');

    const closePrompt = formatTurnPrompt({
      kind: 'worker_completion',
      prompt: 'Task finished.',
    } as Parameters<typeof formatTurnPrompt>[0]);
    expect(closePrompt).toContain('reply_to_owner');
    expect(closePrompt).toContain('no_action_needed');
    expect(closePrompt).not.toContain('<noop/>');
    expect(TURN_CLOSING_PROMPT).toContain('reply_to_owner');
    expect(TURN_CLOSING_PROMPT).not.toMatch(/reply (with|exactly)\s+`?<noop\/>`/i);
    expect(handBackInstruction()).toContain('no_action_needed');
    expect(handBackInstruction()).not.toContain('<noop/>');
  });

  test('reply_to_owner strips trailing <replies> markup from stored outcome text', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const replyTool = mountedTools(s, 'turn-reply-strip-1').find(
      (t) => t.name === 'reply_to_owner',
    );
    const out = (await replyTool?.invoke({
      text: '结论一句话。<replies>["选 A"]</replies>',
    })) as { kind?: string } | undefined;
    const row = readTurnOutcome(s.db, 'turn-reply-strip-1');
    expect(row?.kind).toBe('reply');
    expect(JSON.stringify(row)).not.toContain('<replies>');
    expect(JSON.stringify(out ?? {})).not.toContain('<replies>');
  });

  test('non-OAR isStrictNoop parsing is unchanged (regression lock)', () => {
    expect(isStrictNoop('<noop/>', { isDirectUserTurn: false })).toBe(true);
    expect(isStrictNoop('<noop/>', { isDirectUserTurn: true })).toBe(false);
    expect(isStrictNoop('正常回复', { isDirectUserTurn: false })).toBe(false);
  });
  test('T1-E1: dedupeKey survives a fresh SQLite connection reopen and suppresses repeat delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 't1-dedupe-restart-'));
    const file = join(dir, 'restart.db');
    try {
      const h1 = openDbWithHandle(file);
      const firstTool = createReplyToOwnerTool({
        resolveTurn: () => ({ turnId: 'inst1-turn-1', threadId: 'thread-dedupe-restart' }),
        record: (input) => recordTurnOutcome({ db: h1.db, ...input }),
      });
      const r1 = (await firstTool.invoke({
        text: '构建任务第三次失败，需要老板介入',
        dedupeKey: 'wake:todo-build-a:rev-3',
      })) as { recorded: boolean; duplicate: boolean };
      expect(r1).toMatchObject({ recorded: true, duplicate: false });
      h1.close();

      // Fresh connection on the same SQLite file simulates restart on disk state only.
      const h2 = openDbWithHandle(file);
      try {
        const secondTool = createReplyToOwnerTool({
          resolveTurn: () => ({ turnId: 'inst2-turn-1', threadId: 'thread-dedupe-restart' }),
          record: (input) => recordTurnOutcome({ db: h2.db, ...input }),
        });
        const r2 = (await secondTool.invoke({
          text: '构建任务第三次失败，需要老板介入',
          dedupeKey: 'wake:todo-build-a:rev-3',
        })) as { recorded: boolean; duplicate: boolean; deduplicatedBy?: string };
        expect(r2).toMatchObject({
          recorded: false,
          duplicate: true,
          deduplicatedBy: 'dedupeKey',
        });
        expect(readTurnOutcomeKind(h2.db, 'inst2-turn-1')).toBe('no_action');
        const replyRows = h2.db
          .select()
          .from(coordinatorTurnOutcome)
          .where(eq(coordinatorTurnOutcome.kind, 'reply'))
          .all();
        expect(replyRows).toHaveLength(1);

        // Settlement plan for the second turn delivers zero bubbles even if model emits prose.
        const plan2 = planOwnerTurnDelivery({
          outcomeKind: 'no_action',
          outcomeText: null,
          resultStatus: 'completed',
          assistantText: '再汇报一次这个告警',
          settledDirectUserTurn: false,
          explicitNotifyOnly: true,
          failureWake: false,
          hasOwnerQuestion: false,
        });
        expect(plan2.deliver).toBe(false);
        expect(plan2.historyText).toBe('');
      } finally {
        h2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('T1-E4: sibling keys stay independent and concurrent same-key calls claim at most once', async () => {
    const s = boot();
    const toolFor = (turnId: string, threadId = 'thread-sibling') =>
      createReplyToOwnerTool({
        resolveTurn: () => ({ turnId, threadId }),
        record: (input) => recordTurnOutcome({ db: s.db, ...input }),
      });

    const a1 = await toolFor('turn-sib-a1').invoke({ text: '任务 A 告警', dedupeKey: 'K' });
    expect(a1).toMatchObject({ recorded: true });
    const b1 = await toolFor('turn-sib-b1').invoke({ text: '任务 B 告警', dedupeKey: 'K2' });
    expect(b1).toMatchObject({ recorded: true });
    const otherThread = await toolFor('turn-sib-other', 'thread-other').invoke({
      text: '另一线程独立告警',
      dedupeKey: 'K',
    });
    expect(otherThread).toMatchObject({ recorded: true });

    const repeatA = (await toolFor('turn-sib-a2').invoke({
      text: '任务 A 重复告警',
      dedupeKey: 'K',
    })) as { recorded: boolean; duplicate: boolean };
    expect(repeatA).toMatchObject({ recorded: false, duplicate: true });
    // Silence on turn-sib-a2 must not suppress a later new key K3 on todo-A.
    const nextKey = await toolFor('turn-sib-a3').invoke({
      text: '任务 A 新一轮告警',
      dedupeKey: 'K3',
    });
    expect(nextKey).toMatchObject({ recorded: true });

    const raceResults = (await Promise.all([
      toolFor('turn-race-1').invoke({ text: '并发告警正文', dedupeKey: 'K-RACE' }),
      toolFor('turn-race-2').invoke({ text: '并发告警正文', dedupeKey: 'K-RACE' }),
    ])) as Array<{ recorded: boolean; duplicate: boolean }>;
    expect(raceResults.filter((r) => r.recorded)).toHaveLength(1);
    expect(raceResults.filter((r) => r.duplicate)).toHaveLength(1);
    const raceReplies = s.db
      .select()
      .from(coordinatorTurnOutcome)
      .where(
        and(
          eq(coordinatorTurnOutcome.dedupeKey, 'K-RACE'),
          eq(coordinatorTurnOutcome.kind, 'reply'),
        ),
      )
      .all();
    expect(raceReplies).toHaveLength(1);
  });

  test('dedupeKey and delivery planning enforce validation, B-02 fail-closed and direct-user safety', () => {
    expect(() =>
      recordTurnOutcome({
        db: undefined as never,
        turnId: 'turn-x',
        threadId: 'thread-x',
        kind: 'reply',
        text: 'hi',
        dedupeKey: 'x'.repeat(201),
      }),
    ).toThrow(HttpError);

    const base = {
      outcomeKind: null,
      outcomeText: null,
      resultStatus: 'completed',
      assistantText: '',
      settledDirectUserTurn: false,
      explicitNotifyOnly: false,
      failureWake: true,
      hasOwnerQuestion: false,
    };
    // B-02: crashed/silent completion on failure wake surfaces exactly one fallback notice.
    const nonePlan = planOwnerTurnDelivery(base);
    expect(nonePlan).toMatchObject({
      deliver: true,
      fallbackFailClosed: true,
      recordAbsentNone: true,
      text: FAILURE_WAKE_FALLBACK_NOTICE,
    });
    // Plain failure explanation without tool still delivers that explanation verbatim.
    const explainedPlan = planOwnerTurnDelivery({
      ...base,
      assistantText: '任务 #1 失败了：boom。',
    });
    expect(explainedPlan).toMatchObject({ deliver: true, text: '任务 #1 失败了：boom。' });
    // Explicit recorded reply_to_owner survives trailing model failure after tool success.
    const postToolFailPlan = planOwnerTurnDelivery({
      ...base,
      resultStatus: 'failed',
      assistantText: '',
      outcomeKind: 'reply',
      outcomeText: '已录好的老板回复',
    });
    expect(postToolFailPlan).toMatchObject({
      deliver: true,
      text: '已录好的老板回复',
      fromClosingTool: true,
    });
    // Same failure wake closed explicitly via no_action_needed emits zero notices.
    const silentPlan = planOwnerTurnDelivery({
      ...base,
      outcomeKind: 'no_action',
      assistantText: 'trailing silent prose',
    });
    expect(silentPlan.deliver).toBe(false);
    expect(silentPlan.historyText).toBe('');
    // Runtime-level turn failure already emits CHIEF_TURN_ERROR card; never double-notify.
    const runtimeFailPlan = planOwnerTurnDelivery({ ...base, resultStatus: 'failed' });
    expect(runtimeFailPlan.deliver).toBe(false);
    // Routine non-failure wake with no disposition stays silent (0 bubbles).
    const routinePlan = planOwnerTurnDelivery({ ...base, failureWake: false });
    expect(routinePlan).toMatchObject({ deliver: false, recordAbsentNone: true });
    // ask_user card counts as explicit non-silent delivery (no 'none' row, no fallback notice).
    const askedPlan = planOwnerTurnDelivery({ ...base, hasOwnerQuestion: true });
    expect(askedPlan).toMatchObject({ deliver: false, recordAbsentNone: false });
    // Mistaken no_action on a direct user turn never silences an answer to the owner.
    const userFallback = planOwnerTurnDelivery({
      ...base,
      outcomeKind: 'no_action',
      failureWake: false,
      settledDirectUserTurn: true,
      assistantText: '直接回答老板的问题',
    });
    expect(userFallback).toMatchObject({ deliver: true, text: '直接回答老板的问题' });
  });

  test('recordAbsentTurnOutcome persists kind=none idempotently and 6000-char CJK/emoji text roundtrips', () => {
    const s = boot();
    recordAbsentTurnOutcome({ db: s.db, turnId: 'turn-none-idem', threadId: 'thread-none' });
    recordAbsentTurnOutcome({ db: s.db, turnId: 'turn-none-idem', threadId: 'thread-none' });
    expect(
      s.db
        .select()
        .from(coordinatorTurnOutcome)
        .where(eq(coordinatorTurnOutcome.turnId, 'turn-none-idem'))
        .all(),
    ).toHaveLength(1);
    expect(readTurnOutcomeKind(s.db, 'turn-none-idem')).toBe('none');

    const longText = '中文摘要 🚀 日本語の要約テスト 😀 '.repeat(350).slice(0, 6000);
    expect(longText.length).toBe(6000);
    const out = recordTurnOutcome({
      db: s.db,
      turnId: 'turn-long-cjk',
      threadId: 'thread-none',
      kind: 'reply',
      text: longText,
    });
    expect(out.recorded).toBe(true);
    expect(readTurnOutcome(s.db, 'turn-long-cjk')?.text).toBe(longText);
    const plan = planOwnerTurnDelivery({
      outcomeKind: 'reply',
      outcomeText: longText,
      resultStatus: 'completed',
      assistantText: '',
      settledDirectUserTurn: false,
      explicitNotifyOnly: false,
      failureWake: false,
      hasOwnerQuestion: false,
    });
    expect(plan.deliver).toBe(true);
    expect(plan.text).toBe(longText);

    // Input length and evidence rules guard malformed input at the boundary.
    expect(() =>
      recordTurnOutcome({
        db: s.db,
        turnId: 'turn-none-idem',
        threadId: 'thread-none',
        kind: 'reply',
        text: '不同内容',
      }),
    ).toThrow(HttpError);
  });

  test('T1-E2 & T1-B03: consecutive silent wake_settle turns leave 0 history hits and 0 owner bubbles', async () => {
    const s = boot();
    const first = (await mountedTools(s, 'turn-progress-1')
      .find((t) => t.name === 'no_action_needed')
      ?.invoke({ reason: 'nothing_new' })) as { recorded: boolean; kind: string };
    const second = (await mountedTools(s, 'turn-progress-2')
      .find((t) => t.name === 'no_action_needed')
      ?.invoke({ reason: 'already_reported' })) as { recorded: boolean; kind: string };
    expect(first).toMatchObject({ recorded: true, kind: 'no_action' });
    expect(second).toMatchObject({ recorded: true, kind: 'no_action' });

    for (const turnId of ['turn-progress-1', 'turn-progress-2']) {
      const plan = planOwnerTurnDelivery({
        outcomeKind: readTurnOutcomeKind(s.db, turnId),
        outcomeText: null,
        resultStatus: 'completed',
        assistantText: 'non-actionable progress chatter',
        settledDirectUserTurn: false,
        explicitNotifyOnly: false,
        failureWake: false,
        hasOwnerQuestion: false,
      });
      expect(plan.deliver).toBe(false);
      expect(plan.historyText).toBe('');
    }
    const hits = searchCoordinatorHistory(s.db, {
      teamId: s.team.id,
      threadId: 'thread-outcome-test',
      query: 'no_action_needed',
    });
    expect(hits.hits).toEqual([]);
  });

  test('clean no-diff and direct-note settle wakes fail closed on internal_only or empty drop while preserving already_reported silence', () => {
    const fallback =
      '[更新会话存储方案](todo:todo-d65-1) 已完成（已按你在任务中的补充说明处理：会话存储改用 Postgres 并保留旧迁移脚本）。';
    const suppressedInternal = planOwnerTurnDelivery({
      outcomeKind: 'no_action',
      outcomeText: null,
      outcomeReason: 'internal_only',
      resultStatus: 'completed',
      assistantText: '',
      settledDirectUserTurn: false,
      explicitNotifyOnly: false,
      failureWake: false,
      settleFallbackNotice: fallback,
      hasOwnerQuestion: false,
    });
    expect(suppressedInternal.deliver).toBe(true);
    expect(suppressedInternal.fallbackFailClosed).toBe(true);
    expect(suppressedInternal.text).toBe(fallback);

    const silentDrop = planOwnerTurnDelivery({
      outcomeKind: null,
      outcomeText: null,
      outcomeReason: null,
      resultStatus: 'completed',
      assistantText: '',
      settledDirectUserTurn: false,
      explicitNotifyOnly: false,
      failureWake: false,
      settleFallbackNotice: fallback,
      hasOwnerQuestion: false,
    });
    expect(silentDrop.deliver).toBe(true);
    expect(silentDrop.fallbackFailClosed).toBe(true);
    expect(silentDrop.text).toBe(fallback);

    for (const reason of ['already_reported', 'nothing_new', 'ignored_untrusted'] as const) {
      const explicitSilent = planOwnerTurnDelivery({
        outcomeKind: 'no_action',
        outcomeText: null,
        outcomeReason: reason,
        resultStatus: 'completed',
        assistantText: '',
        settledDirectUserTurn: false,
        explicitNotifyOnly: false,
        failureWake: false,
        settleFallbackNotice: fallback,
        hasOwnerQuestion: false,
      });
      expect(explicitSilent.deliver).toBe(false);
    }
  });

  test('reply_to_owner tool contract instructs declarative status replies without trailing offer questions', () => {
    const tool = createReplyToOwnerTool({
      resolveTurn: () => ({ turnId: 'turn-desc', threadId: 'thread-desc' }),
      record: () => ({}),
    });
    expect(tool.description).toContain(
      'crisp declarative sentences without trailing offer questions',
    );
  });
});
