import {
  type AskUserQuestionContent,
  type MachineAccountEntry,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
  todo,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { compactionStateBlock } from '../src/runtime/conversations/compaction-state.js';
import {
  askQuestionContentOf,
  CHIEF_TURN_END_REASON,
  cancelPendingQuestions,
} from '../src/runtime/coordinator/coordinator-question-store.js';
import { createOrGetQuestion } from '../src/runtime/coordinator/coordinator-questions.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { planHarnessChange } from '../src/runtime/coordinator/left-harness-sessions.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import {
  requeueMissedWorkerWakes,
  requeueParkedTurnsAhead,
  retryFailedChiefTurns,
  TURN_ERROR_ID_PREFIX,
} from '../src/runtime/coordinator/retry.js';
import { threadAccountId } from '../src/runtime/coordinator/thread-account.js';
import { renderWakeState, wakeStateToken } from '../src/runtime/coordinator/wake-state.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { setTodoPhase } from '../src/runtime/tasks/todos.js';
import { bootServer, insertMachine, runnerConfirmingAccountChanges, seedRoute } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board, HEAD } from './task-merge-harness.js';

const TOKEN = 'owner-token-acct-merge-wake';
const HOUR_MS = 60 * 60 * 1000;
const GEMINI = 'gemini-4-hydrogen';
const MERGE_LABEL = '合并到主干并验收上线';
const NEWER_SHA = 'e'.repeat(40);

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function quotaUsage(usedPercent: number) {
  const resetsAt = new Date(Date.now() + HOUR_MS).toISOString();
  return {
    usage: {
      updatedAt: Date.now(),
      windows: [{ name: 'gemini-weekly', id: 'gemini-weekly', usedPercent, resetsAt }],
    },
  };
}

function account(id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return { id, label: id, state: 'signed-in', paused: false, hostLogin: true, ...extra };
}

function setupSupervisor(
  accounts: MachineAccountEntry[],
  opts?: {
    onPrompt?: (ctx: {
      callIndex: number;
      nativeId: string;
      prompt: string;
      emit: (event: Record<string, unknown>) => void;
    }) => void;
  },
) {
  const s = bootServer({ authToken: TOKEN });
  disposables.push(() => s.dispose());
  s.db
    .update(teamTable)
    .set({ automaticAccountSwitching: true })
    .where(eq(teamTable.id, s.team.id))
    .run();
  const machineId = insertMachine(s, {
    name: 'mac-mini',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      accounts: { antigravity: { activeAccountId: 'acct-a', accounts } },
    },
  });
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const threadId = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chiefRow).id;
  const store = oarStreamStoreOf(s.ctx);
  const opens: Array<{
    nativeId: string;
    resume: string | undefined;
    env: Readonly<Record<string, string | null>> | undefined;
  }> = [];
  const prompts: Array<{ nativeId: string; prompt: string }> = [];
  let openSeq = 0;
  let promptSeq = 0;

  const runtime = {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' };
    },
    async session(
      _installation: unknown,
      sessionOpts: { resume?: string; env?: Record<string, string | null> },
    ) {
      openSeq += 1;
      const nativeId = sessionOpts.resume ?? `native-${openSeq}`;
      opens.push({ nativeId, resume: sessionOpts.resume, env: sessionOpts.env });
      const observers = new Set<(record: never) => void>();
      const emit = (event: Record<string, unknown>) => {
        for (const observer of [...observers]) {
          observer({
            kind: 'frame',
            seq: 0,
            receivedAt: Date.now(),
            sessionId: nativeId,
            agentPath: [],
            body: { type: 'assistant', events: [event] },
          } as never);
        }
      };
      return {
        id: nativeId,
        rawEvents(observer: (record: never) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(prompt: string) {
          promptSeq += 1;
          prompts.push({ nativeId, prompt });
          if (opts?.onPrompt) {
            opts.onPrompt({ callIndex: promptSeq, nativeId, prompt, emit });
          } else {
            emit({
              kind: 'tool_call_started',
              callId: `tc-${promptSeq}`,
              tool: 'list_tasks',
              input: {},
            });
            emit({
              kind: 'tool_call_ended',
              callId: `tc-${promptSeq}`,
              result: { ok: true },
              isError: false,
            });
            emit({ kind: 'text_delta', text: 'ok' });
            emit({ kind: 'turn_ended', outcome: { kind: 'completed' } });
          }
          return { kind: 'accepted' };
        },
        async abort() {
          return { kind: 'accepted' };
        },
        async waitForIdle() {},
        async dispose() {},
      };
    },
  };

  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store,
    streamsDir: `${s.dataDir}/streams`,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    hub: s.hub,
    user: s.user,
    homeDir: s.dataDir,
    dataDir: s.dataDir,
    registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime as never } }),
    loadAppendSystemPrompt: () => null,
  });
  disposables.push(() => supervisor.disposeAll());

  const runUserTurn = async (text: string) => {
    s.db
      .insert(chiefMessage)
      .values({
        id: `u-${nowMs()}-${Math.random().toString(36).slice(2, 6)}`,
        threadId,
        role: 'user',
        content: text,
        origin: 'user',
        createdAt: nowMs(),
      })
      .run();
    return supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: text,
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });
  };

  const setAccounts = (next: MachineAccountEntry[], activeAccountId = 'acct-a') => {
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...row!.capabilities!,
          accounts: { antigravity: { activeAccountId, accounts: next } },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();
  };

  const notices = () =>
    s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .map((r) => JSON.stringify(r.content))
      .filter((c) => c.includes('account_switched'));

  return {
    s,
    machineId,
    threadId,
    store,
    supervisor,
    opens,
    prompts,
    runUserTurn,
    setAccounts,
    notices,
  };
}

function seedSimpleThread() {
  const s = bootServer({ authToken: TOKEN });
  disposables.push(() => s.dispose());
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const threadId = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chiefRow).id;
  return { s, threadId };
}

describe('coordinator cross-account resume & wake replay fixes', () => {
  test('1. manual account switch forces fresh native session with handoff; same-account and switch-back-before-turn still resume', async () => {
    const ctx = setupSupervisor([account('acct-a'), account('acct-b')]);
    const runner = runnerConfirmingAccountChanges(ctx.s, ctx.machineId);
    disposables.push(runner.release);

    const r1 = await ctx.runUserTurn('first message');
    expect(r1.status).toBe('completed');
    expect(ctx.opens[0]?.nativeId).toBe('native-1');
    expect(ctx.store.readSessionMetadata(r1.sessionId)?.nativeSessionAccountId).toBe('acct-a');

    await ctx.supervisor.disposeThreadSession(ctx.threadId);
    const r2 = await ctx.runUserTurn('second message');
    expect(r2.status).toBe('completed');
    expect(ctx.opens[1]?.resume).toBe('native-1');

    const switchToB = await ctx.s.app.request(
      `/api/teams/${ctx.s.team.id}/machines/${ctx.machineId}/accounts/antigravity/active`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'acct-b' }),
      },
    );
    expect(switchToB.status).toBe(200);
    await ctx.supervisor.disposeThreadSession(ctx.threadId);

    const r3 = await ctx.runUserTurn('after switching to acct-b');
    expect(r3.status).toBe('completed');
    expect(ctx.opens[2]?.resume).toBeUndefined();
    expect(ctx.opens[2]?.nativeId).not.toBe('native-1');
    expect(ctx.prompts[2]?.prompt).toContain('[Conversation handoff summary');
    expect(ctx.store.readSessionMetadata(r3.sessionId)?.nativeSessionAccountId).toBe('acct-b');
    expect(ctx.notices()).toHaveLength(0);

    const switchToA = await ctx.s.app.request(
      `/api/teams/${ctx.s.team.id}/machines/${ctx.machineId}/accounts/antigravity/active`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'acct-a' }),
      },
    );
    expect(switchToA.status).toBe(200);
    const switchBackToB = await ctx.s.app.request(
      `/api/teams/${ctx.s.team.id}/machines/${ctx.machineId}/accounts/antigravity/active`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'acct-b' }),
      },
    );
    expect(switchBackToB.status).toBe(200);
    await ctx.supervisor.disposeThreadSession(ctx.threadId);

    const r4 = await ctx.runUserTurn('back on acct-b before running on acct-a');
    expect(r4.status).toBe('completed');
    expect(ctx.opens[3]?.resume).toBe(ctx.opens[2]?.nativeId);
  });

  test('2. automatic between-turn account switch forces fresh native session with handoff and writes notice', async () => {
    const ctx = setupSupervisor([
      account('acct-a', quotaUsage(10)),
      account('acct-b', quotaUsage(10)),
    ]);
    const r1 = await ctx.runUserTurn('turn on healthy acct-a');
    expect(r1.status).toBe('completed');
    expect(ctx.opens[0]?.nativeId).toBe('native-1');
    expect(ctx.store.readSessionMetadata(r1.sessionId)?.nativeSessionAccountId).toBe('acct-a');

    ctx.setAccounts([account('acct-a', quotaUsage(100)), account('acct-b', quotaUsage(10))]);
    const r2 = await ctx.runUserTurn('turn after acct-a exhausted');
    expect(r2.status).toBe('completed');
    expect(ctx.opens[1]?.resume).toBeUndefined();
    expect(ctx.opens[1]?.nativeId).not.toBe('native-1');
    expect(ctx.prompts[1]?.prompt).toContain('[Conversation handoff summary');
    expect(ctx.store.readSessionMetadata(r2.sessionId)?.accountId).toBe('acct-b');
    expect(ctx.store.readSessionMetadata(r2.sessionId)?.nativeSessionAccountId).toBe('acct-b');
    expect(ctx.notices()).toHaveLength(0);
  });

  test('3a. in-turn quota failure after ask_user tool call does not replay the turn, keeps card pending, and moves next turn account', async () => {
    let ctxRef!: ReturnType<typeof setupSupervisor>;
    const ctx = setupSupervisor(
      [account('acct-a', quotaUsage(10)), account('acct-b', quotaUsage(10))],
      {
        onPrompt: ({ callIndex, emit }) => {
          if (callIndex === 1) {
            emit({ kind: 'tool_call_started', callId: 'tc-ask-1', tool: 'ask_user' });
            createOrGetQuestion(
              {
                db: ctxRef.s.db,
                hub: ctxRef.s.hub,
                convHub: ctxRef.s.convHub,
                user: ctxRef.s.user,
              },
              {
                threadId: ctxRef.threadId,
                requestId: 'ask-card-1',
                questions: [{ header: '合并确认', question: '是否合并？', options: [] }],
                askedFor: ['step-wake-1'],
                parked: true,
              },
            );
            emit({ kind: 'tool_call_ended', callId: 'tc-ask-1', result: 'ok' });
            emit({
              kind: 'turn_ended',
              outcome: { kind: 'failed', failure: 'quota', reason: '429 usage limit reached' },
            });
            return;
          }
          emit({ kind: 'text_delta', text: 'unexpected replay' });
          emit({ kind: 'turn_ended', outcome: { kind: 'completed' } });
        },
      },
    );
    ctxRef = ctx;

    const res = await ctx.supervisor.runTurn({
      teamId: ctx.s.team.id,
      threadId: ctx.threadId,
      kind: 'worker_completion',
      messageId: 'step-wake-1',
      prompt: 'worker finished',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });
    expect(res.status).toBe('failed');
    expect(ctx.prompts).toHaveLength(1);
    const card = askQuestionContentOf(
      ctx.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-card-1')).get()?.content,
    );
    expect(card?.status).toBe('pending');
    expect(
      threadAccountId(ctx.store, { teamId: ctx.s.team.id, threadId: ctx.threadId }, 'antigravity'),
    ).toBe('acct-b');
  });

  test('3b. in-turn thinking mismatch / history-only failure after tool call does not replay, while pre-output quota failure still retries', async () => {
    const afterTool = setupSupervisor([account('acct-a'), account('acct-b')], {
      onPrompt: ({ emit }) => {
        emit({ kind: 'tool_call_started', callId: 'tc-1', tool: 'inspect_task' });
        emit({ kind: 'tool_call_ended', callId: 'tc-1', result: 'ok' });
        emit({
          kind: 'turn_ended',
          outcome: {
            kind: 'failed',
            failure: 'provider',
            reason: 'invalid `signature` in `thinking` block',
          },
        });
      },
    });
    const rAfterTool = await afterTool.supervisor.runTurn({
      teamId: afterTool.s.team.id,
      threadId: afterTool.threadId,
      kind: 'worker_completion',
      messageId: 'step-tool-sig',
      prompt: 'worker finished',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });
    expect(rAfterTool.status).toBe('failed');
    expect(afterTool.prompts).toHaveLength(1);

    const beforeOutput = setupSupervisor(
      [account('acct-a', quotaUsage(10)), account('acct-b', quotaUsage(10))],
      {
        onPrompt: ({ callIndex, emit }) => {
          if (callIndex === 1) {
            emit({
              kind: 'turn_ended',
              outcome: { kind: 'failed', failure: 'quota', reason: '429 usage limit reached' },
            });
            return;
          }
          emit({ kind: 'tool_call_started', callId: 'tc-2', tool: 'list_tasks' });
          emit({ kind: 'tool_call_ended', callId: 'tc-2', result: 'ok' });
          emit({ kind: 'text_delta', text: 'retried on acct-b' });
          emit({ kind: 'turn_ended', outcome: { kind: 'completed' } });
        },
      },
    );
    const rBeforeOutput = await beforeOutput.supervisor.runTurn({
      teamId: beforeOutput.s.team.id,
      threadId: beforeOutput.threadId,
      kind: 'user',
      prompt: 'hello',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });
    expect(rBeforeOutput.status).toBe('completed');
    expect(beforeOutput.prompts).toHaveLength(2);
    expect(beforeOutput.store.readSessionMetadata(rBeforeOutput.sessionId)?.accountId).toBe(
      'acct-b',
    );
  });

  test('4. delivered pure worker_completion wakes are never replayed across retries, while undelivered wakes and user turns still retry', () => {
    const { s, threadId } = seedSimpleThread();
    const db = s.db;
    const base = nowMs() - 10_000;
    const addInput = (
      id: string,
      content: string,
      createdAt: number,
      ownerMessageIds: string[] = [],
      state: 'consumed' | 'pending' = 'consumed',
    ) => {
      db.insert(coordinatorInput)
        .values({
          id,
          threadId,
          stepId: id,
          kind: 'initial',
          ownerMessageIds,
          content,
          state,
          entryId: state === 'consumed' ? `e-${id}` : null,
          createdAt,
        })
        .run();
    };
    const addErr = (stepId: string, createdAt: number, withBlock = false) => {
      db.insert(chiefMessage)
        .values({
          id: `${TURN_ERROR_ID_PREFIX}${stepId}`,
          threadId,
          role: 'system',
          content: JSON.stringify({
            kind: 'chief_turn_error',
            message: '429 quota exceeded',
            ...(withBlock
              ? {
                  block: {
                    reason: 'signed_out',
                    machineId: 'mach-1',
                    machineName: 'mac-mini',
                    vendor: 'antigravity',
                    accountLabel: 'acct-a',
                  },
                }
              : {}),
          }),
          createdAt,
        })
        .run();
    };
    const pendingRows = () =>
      db
        .select()
        .from(coordinatorInput)
        .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
    const hasErr = (stepId: string) =>
      db
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}${stepId}`))
        .get() !== undefined;

    // (a) Delivered via sealed assistant segment
    addInput('s-seg', '[wake:settle] provenance=watch:td1\nTask 1 finished', base);
    db.insert(chiefMessage)
      .values({
        id: 'chief-msg-s-seg-seg-0',
        threadId,
        role: 'assistant',
        content: [{ type: 'text', text: 'Task 1 is ready to merge.' }],
        createdAt: base + 10,
      })
      .run();
    addErr('s-seg', base + 20, true);
    addInput('s-head', 'later turn', base + 30, [], 'pending');
    expect(requeueMissedWorkerWakes(db, threadId, 's-head')).toBe(0);
    expect(hasErr('s-seg')).toBe(false);

    // (b) Delivered via pending parked merge confirmation card
    // Reset thread inputs cleanly so failedTurnsSinceLastRun inspects s-card directly
    db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    addInput('s-card', '[wake:settle] provenance=watch:td2\nTask 2 finished', base + 100);
    createOrGetQuestion(
      { db, hub: s.hub, user: s.user },
      {
        threadId,
        requestId: 'ask-delivered',
        questions: [{ header: '合并确认', question: '合并吗？', options: [] }],
        askedFor: ['s-card'],
        parked: true,
      },
    );
    addErr('s-card', base + 120, true);
    addInput('s-head', 'later turn', base + 130, [], 'pending');
    expect(requeueParkedTurnsAhead(db, threadId, 's-head')).toBe(0);
    expect(hasErr('s-card')).toBe(false);

    // retryFailedChiefTurns returns { retried: 0 } and keeps activeRun null
    db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    addInput('s-card-2', '[wake:settle] provenance=watch:td3\nTask 3 finished', base + 200);
    createOrGetQuestion(
      { db, hub: s.hub, user: s.user },
      {
        threadId,
        requestId: 'ask-delivered-2',
        questions: [{ header: '合并确认', question: '合并吗？', options: [] }],
        askedFor: ['s-card-2'],
        parked: true,
      },
    );
    addErr('s-card-2', base + 220);
    const retriedDelivered = retryFailedChiefTurns(
      { db, hub: s.hub, user: s.user },
      s.team.id,
      threadId,
    );
    expect(retriedDelivered.retried).toBe(0);
    expect(
      db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get()?.activeRun,
    ).toBeNull();
    expect(pendingRows()).toHaveLength(0);
    expect(hasErr('s-card-2')).toBe(false);

    // Sibling negative control: undelivered pure watch wake IS requeued
    db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    addInput('s-undelivered', '[wake:settle] provenance=watch:td4\nTask 4 finished', base + 300);
    addErr('s-undelivered', base + 320);
    addInput('s-head-2', 'later turn', base + 330, [], 'pending');
    expect(requeueMissedWorkerWakes(db, threadId, 's-head-2')).toBe(1);
    expect(pendingRows().map((r) => r.content)).toEqual([
      expect.stringContaining('later turn'),
      expect.stringContaining('Task 4 finished'),
    ]);

    // Sibling negative control: failed user turn IS retried
    db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    addInput('s-user', 'please check status', base + 400, ['msg-u1']);
    addErr('s-user', base + 420);
    const retriedUser = retryFailedChiefTurns(
      { db, hub: s.hub, user: s.user },
      s.team.id,
      threadId,
    );
    expect(retriedUser.retried).toBe(1);
    expect(pendingRows()).toHaveLength(1);
  });

  test('5. renderWakeState and compactionStateBlock suppress duplicate merge card requests for the same (sessionId, headSha)', async () => {
    const t = await board();
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    await testCoordinatorMcpTool(t.srv, 'ask_user', {
      threadId,
      sessionId: 'coord-session-dedupe',
      askUserParkMs: 0,
    }).invoke({
      requestId: 'ask-open-merge',
      mergeSessionId: 'sess_box',
      questions: [{ header: 'x', question: '要把计数框合并到 main 吗？', options: [] }],
    });

    const sameCommit = renderWakeState(
      t.srv.db,
      wakeStateToken('closing', 'todo_box', {
        sessionId: 'sess_box',
        receipt: { branch: 'cairn/task-sess_box', headSha: HEAD, ahead: 1 },
      }),
      { threadId, stepId: 'step-replay' },
    );
    expect(sameCommit).not.toContain('Then call ask_user');
    expect(sameCommit).toContain('ask-open-merge');
    expect(sameCommit).toContain('no_action_needed');

    const block = compactionStateBlock(t.srv.db, { teamId: t.srv.team.id, threadId });
    expect(block).toContain('sess_box');
    expect(block).toContain(HEAD.slice(0, 7));

    const newerCommit = renderWakeState(
      t.srv.db,
      wakeStateToken('closing', 'todo_box', {
        sessionId: 'sess_box',
        receipt: { branch: 'cairn/task-sess_box', headSha: NEWER_SHA, ahead: 2 },
      }),
      { threadId, stepId: 'step-new-commit' },
    );
    expect(newerCommit).toContain(
      'Then call ask_user to ask whether to merge: mergeSessionId=sess_box',
    );
  });

  test('6. merge confirmation cards survive unrelated owner messages, typed merge text, and turn abort, and close on ship_task or task end', async () => {
    const t = await board();
    seedRoute(t.srv, 'coordinator', {
      id: 'agent_merge_guard',
      provider: 'stub-gw',
      modelId: 'stub-model',
    });
    const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
    const readCard = (id: string) =>
      askQuestionContentOf(
        t.srv.db.select().from(chiefMessage).where(eq(chiefMessage.id, id)).get()?.content,
      ) as AskUserQuestionContent | null;

    // Create a pending merge card (unparked via createOrGetQuestion with merge metadata so invoke doesn't block 20s) and a sibling regular choice card
    const mergePlan = {
      sessionId: 'sess_box',
      headSha: HEAD,
      option: MERGE_LABEL,
    };
    createOrGetQuestion(chiefDeps, {
      threadId,
      requestId: 'ask-merge-keep',
      questions: [
        {
          header: '合并确认',
          question: '要把改动合并到 main 吗？',
          options: [
            { label: MERGE_LABEL, recommended: true },
            { label: '仅提 PR 暂不合并' },
            { label: '暂不合并，继续修改' },
          ],
        },
      ],
      askedFor: ['step-1'],
      merge: mergePlan,
    });
    createOrGetQuestion(chiefDeps, {
      threadId,
      requestId: 'ask-regular-choice',
      questions: [
        {
          header: 'style',
          question: 'Pick a color',
          options: [{ label: 'blue' }, { label: 'green' }],
        },
      ],
      askedFor: ['step-1'],
    });

    // Unrelated owner message leaves merge card pending while closing regular choice card
    const unrelatedRes = await t.srv.app.request(`/api/conversations/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '顺便查一下 CI' }),
    });
    expect(unrelatedRes.status).toBeLessThan(300);
    expect(readCard('ask-merge-keep')?.status).toBe('pending');
    expect(readCard('ask-regular-choice')?.status).toBe('cancelled');
    expect(readCard('ask-regular-choice')?.cancelKind).toBe('superseded_by_message');

    // Typing exact merge button label in composer does NOT silently mark the merge card answered
    const exactLabelRes = await t.srv.app.request(`/api/conversations/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: MERGE_LABEL }),
    });
    expect(exactLabelRes.status).toBeLessThan(300);
    expect(readCard('ask-merge-keep')?.status).toBe('pending');
    expect(t.task().ship ?? null).toBeNull();

    // cancelPendingQuestions with includeParked:true parks (never cancels) unparked merge card, and leaves parked merge card pending
    cancelPendingQuestions(
      { db: t.srv.db, convHub: t.srv.convHub },
      threadId,
      CHIEF_TURN_END_REASON,
      {
        includeParked: true,
        cancelKind: 'turn_ended',
      },
    );
    expect(readCard('ask-merge-keep')?.status).toBe('pending');
    expect(typeof readCard('ask-merge-keep')?.parkedAt).toBe('number');
    const parkedAtBefore = readCard('ask-merge-keep')?.parkedAt;
    cancelPendingQuestions(
      { db: t.srv.db, convHub: t.srv.convHub },
      threadId,
      CHIEF_TURN_END_REASON,
      {
        includeParked: true,
        cancelKind: 'turn_ended',
      },
    );
    expect(readCard('ask-merge-keep')?.status).toBe('pending');
    expect(readCard('ask-merge-keep')?.parkedAt).toBe(parkedAtBefore);

    // Chat-driven ship_task closes pending merge card as task_ended
    t.srv.db
      .insert(chiefMessage)
      .values({
        id: 'msg-owner-merge',
        threadId,
        role: 'user',
        content: '直接合并 #1 吧',
        origin: 'user',
        createdAt: nowMs(),
      })
      .run();
    const shipRes = await testCoordinatorMcpTool(t.srv, 'ship_task', {
      threadId,
      projectId: 'proj_board',
      sessionId: 'coord-session-merge-guard',
      turnOwnerMessageIds: () => ['msg-owner-merge'],
    }).invoke({ sessionId: 'sess_box', ownerQuote: '直接合并 #1 吧' });
    expect(shipRes).toMatchObject({ ok: true });
    expect(readCard('ask-merge-keep')?.status).toBe('cancelled');
    expect(readCard('ask-merge-keep')?.cancelKind).toBe('task_ended');

    // Task closure (setTodoPhase -> 'closed') closes any pending merge card for that session
    await t.seedTask('closeme', 2);
    t.srv.db.update(todo).set({ phase: 'waiting_merge' }).where(eq(todo.id, 'todo_closeme')).run();
    await testCoordinatorMcpTool(t.srv, 'ask_user', {
      threadId,
      sessionId: 'coord-session-merge-guard',
      askUserParkMs: 0,
    }).invoke({
      requestId: 'ask-merge-closeme',
      mergeSessionId: 'sess_closeme',
      questions: [{ header: 'x', question: '合并吗？', options: [] }],
    });
    expect(readCard('ask-merge-closeme')?.status).toBe('pending');
    setTodoPhase({ db: t.srv.db, hub: t.srv.hub, user: t.srv.user }, 'todo_closeme', 'closed');
    expect(readCard('ask-merge-closeme')?.status).toBe('cancelled');
    expect(readCard('ask-merge-closeme')?.cancelKind).toBe('task_ended');
  });

  test('7. planHarnessChange preserves nativeOwnerAccountId on cross-harness left sessions only when defined', () => {
    const s = bootServer({ authToken: TOKEN });
    disposables.push(() => s.dispose());
    const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const threadId = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chiefRow).id;
    const store = oarStreamStoreOf(s.ctx);
    const now = nowMs();

    s.db
      .insert(chiefMessage)
      .values({
        id: 'assistant-reply-left-harness',
        threadId,
        role: 'assistant',
        content: 'done',
        createdAt: now - 1000,
      })
      .run();

    s.db
      .insert(sessionTable)
      .values([
        {
          id: 'coord-left-a',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'claude',
          status: 'warm_idle',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now - 1000,
          updatedAt: now - 1000,
        },
        {
          id: 'coord-left-none',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'claude',
          status: 'warm_idle',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now - 1000,
          updatedAt: now - 1000,
        },
      ])
      .run();

    store.writeSessionMetadata('coord-left-a', {
      harnessKey: 'claude',
      nativeSessionAccountId: 'acct-a',
    });
    const withAccount = planHarnessChange(
      { db: s.db, store, now },
      {
        sessionId: 'coord-left-a',
        threadId,
        storedRuntime: 'claude',
        runtime: 'codex',
        model: undefined,
        accountId: 'acct-b',
        nativeSessionId: 'native-a',
      },
    );
    expect(withAccount.switched).toBe(true);
    expect(withAccount.left?.session.accountId).toBe('acct-a');
    expect('accountId' in (withAccount.left?.session ?? {})).toBe(true);

    store.writeSessionMetadata('coord-left-none', {
      harnessKey: 'claude',
    });
    const withoutAccount = planHarnessChange(
      { db: s.db, store, now },
      {
        sessionId: 'coord-left-none',
        threadId,
        storedRuntime: 'claude',
        runtime: 'codex',
        model: undefined,
        accountId: undefined,
        nativeSessionId: 'native-none',
      },
    );
    expect(withoutAccount.switched).toBe(true);
    expect(withoutAccount.left).not.toBeNull();
    expect('accountId' in (withoutAccount.left?.session ?? {})).toBe(false);
  });
});
