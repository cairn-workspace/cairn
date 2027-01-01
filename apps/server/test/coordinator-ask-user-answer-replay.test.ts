import {
  type AskUserQuestionContent,
  type MachineAccountEntry,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  team as teamTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { askQuestionContentOf } from '../src/runtime/coordinator/coordinator-question-store.js';
import { createOrGetQuestion } from '../src/runtime/coordinator/coordinator-questions.js';
import { sweepCoordinatorQuotaRetries } from '../src/runtime/coordinator/coordinator-quota-resume.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { answerChiefQuestion } from '../src/runtime/coordinator/messages.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { retryFailedChiefTurns, TURN_ERROR_ID_PREFIX } from '../src/runtime/coordinator/retry.js';
import { threadAccountId } from '../src/runtime/coordinator/thread-account.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, seedRoute } from './helpers.js';

const TOKEN = 'owner-token-ask-user-replay';
const HOUR_MS = 60 * 60 * 1000;
const GEMINI = 'gemini-4-hydrogen';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function quotaUsage(usedPercent: number, resetOffsetMs = HOUR_MS) {
  const resetsAt = new Date(Date.now() + resetOffsetMs).toISOString();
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
      antigravity: { installed: true, authenticated: true },
      accounts: { antigravity: { activeAccountId: 'acct-a', accounts } },
    },
  });
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const threadId = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chiefRow).id;
  const store = oarStreamStoreOf(s.ctx);
  const opens: Array<{ nativeId: string; resume: string | undefined }> = [];
  const prompts: Array<{ nativeId: string; prompt: string }> = [];
  let openSeq = 0;
  let promptSeq = 0;

  const runtime = {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' };
    },
    async session(_installation: unknown, sessionOpts: { resume?: string }) {
      openSeq += 1;
      const nativeId = sessionOpts.resume ?? `native-${openSeq}`;
      opens.push({ nativeId, resume: sessionOpts.resume });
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

  const insertRunningStep = (stepId: string, content: string, createdAt = nowMs()) => {
    s.db
      .insert(coordinatorInput)
      .values({
        id: stepId,
        threadId,
        stepId,
        kind: 'initial',
        content,
        ownerMessageIds: [],
        state: 'consumed',
        entryId: `entry-${stepId}`,
        createdAt,
      })
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief', stepId, claimedAt: createdAt } as never })
      .where(eq(chiefThread.id, threadId))
      .run();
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

  return {
    s,
    chiefRow,
    threadId,
    store,
    supervisor,
    opens,
    prompts,
    insertRunningStep,
    setAccounts,
  };
}

describe('Coordinator ask_user owner answer preservation and replay (#8957)', () => {
  test('1. hot-hold ask_user answer + quota failure + healthy account switch immediately resumes with exact Q&A', async () => {
    let ctxRef!: ReturnType<typeof setupSupervisor>;
    const stepId = 'step-hot-hold-switch-1';
    const ctx = setupSupervisor(
      [account('acct-a', quotaUsage(10)), account('acct-b', quotaUsage(10))],
      {
        onPrompt: ({ callIndex, emit }) => {
          if (callIndex === 1) {
            emit({ kind: 'tool_call_started', callId: 'tc-ask-1', tool: 'mcp__cairn__ask_user' });
            createOrGetQuestion(
              {
                db: ctxRef.s.db,
                hub: ctxRef.s.hub,
                convHub: ctxRef.s.convHub,
                user: ctxRef.s.user,
              },
              {
                threadId: ctxRef.threadId,
                requestId: 'ask-hot-1',
                questions: [
                  {
                    header: 'Target',
                    question: 'Which environment?',
                    options: [{ label: 'staging' }, { label: 'prod' }],
                  },
                  { header: 'Notes', question: 'Any constraints?', options: [] },
                ],
                askedFor: [stepId],
              },
            );
            answerChiefQuestion(
              {
                db: ctxRef.s.db,
                hub: ctxRef.s.hub,
                convHub: ctxRef.s.convHub,
                user: ctxRef.s.user,
              },
              ctxRef.s.team.id,
              {
                threadId: ctxRef.threadId,
                requestId: 'ask-hot-1',
                answers: [
                  { header: 'Target', choices: ['staging'] },
                  { header: 'Notes', text: 'keep zero downtime [image:shot.png]' },
                ],
              },
            );
            emit({ kind: 'tool_call_ended', callId: 'tc-ask-1', result: 'ok' });
            emit({
              kind: 'turn_ended',
              outcome: { kind: 'failed', failure: 'quota', reason: '429 usage limit reached' },
            });
            return;
          }
          emit({ kind: 'text_delta', text: 'Deploying to staging canary with zero downtime.' });
          emit({ kind: 'turn_ended', outcome: { kind: 'completed' } });
        },
      },
    );
    ctxRef = ctx;
    ctx.insertRunningStep(stepId, 'Start deployment workflow');

    const res = await ctx.supervisor.runTurn({
      teamId: ctx.s.team.id,
      threadId: ctx.threadId,
      kind: 'user',
      messageId: stepId,
      prompt: 'Start deployment workflow',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });

    expect(res.status).toBe('completed');
    expect(ctx.opens).toHaveLength(2);
    expect(ctx.opens[1]?.resume).toBeUndefined();
    expect(ctx.prompts).toHaveLength(2);
    expect(ctx.prompts[1]?.prompt).toContain('The user has answered your earlier questions:');
    expect(ctx.prompts[1]?.prompt).toContain('Target: Which environment?');
    expect(ctx.prompts[1]?.prompt).toContain('Answer: staging');
    expect(ctx.prompts[1]?.prompt).toContain('keep zero downtime [image:shot.png]');
    expect(
      threadAccountId(ctx.store, { teamId: ctx.s.team.id, threadId: ctx.threadId }, 'antigravity'),
    ).toBe('acct-b');
  });

  test('2. hot-hold ask_user answer + all accounts exhausted replays exact Q&A via retryFailedChiefTurns and sweepCoordinatorQuotaRetries idempotently', async () => {
    const ctx = setupSupervisor([account('acct-a', quotaUsage(100))]);
    seedRoute(ctx.s, 'coordinator', { provider: 'antigravity', modelId: GEMINI });
    const stepId = 'step-hot-hold-exhausted-1';
    const createdAt = nowMs() - 10_000;
    ctx.insertRunningStep(stepId, 'Original pre-question prompt', createdAt);

    createOrGetQuestion(
      { db: ctx.s.db, hub: ctx.s.hub, convHub: ctx.s.convHub, user: ctx.s.user },
      {
        threadId: ctx.threadId,
        requestId: 'ask-hot-2',
        questions: [{ header: 'Strategy', question: 'Blue-green or rolling?', options: [] }],
        askedFor: [stepId],
      },
    );
    answerChiefQuestion(
      { db: ctx.s.db, hub: ctx.s.hub, convHub: ctx.s.convHub, user: ctx.s.user },
      ctx.s.team.id,
      {
        threadId: ctx.threadId,
        requestId: 'ask-hot-2',
        answers: [{ header: 'Strategy', text: 'Use blue-green with 10m bake' }],
      },
    );
    ctx.s.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, ctx.threadId))
      .run();
    ctx.s.db
      .insert(chiefMessage)
      .values({
        id: `${TURN_ERROR_ID_PREFIX}${stepId}`,
        threadId: ctx.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: 'chief_turn_error',
          message: 'All accounts unavailable; retry scheduled',
        }),
        createdAt: nowMs() - 5000,
      })
      .run();

    const retried = retryFailedChiefTurns(
      { db: ctx.s.db, hub: ctx.s.hub, convHub: ctx.s.convHub, user: ctx.s.user },
      ctx.s.team.id,
      ctx.threadId,
    );
    expect(retried.retried).toBe(1);

    const queued = ctx.s.db
      .select()
      .from(coordinatorInput)
      .where(
        and(eq(coordinatorInput.threadId, ctx.threadId), eq(coordinatorInput.state, 'pending')),
      )
      .orderBy(asc(coordinatorInput.createdAt))
      .all();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain('The user has answered your earlier questions:');
    expect(queued[0]?.content).toContain('Strategy: Blue-green or rolling?');
    expect(queued[0]?.content).toContain('Use blue-green with 10m bake');
    expect(queued[0]?.content).not.toContain('Original pre-question prompt');

    const secondStepId = queued[0]!.stepId;
    ctx.s.db
      .update(coordinatorInput)
      .set({ state: 'consumed', entryId: `entry-${secondStepId}` })
      .where(eq(coordinatorInput.stepId, secondStepId))
      .run();
    ctx.s.db
      .insert(chiefMessage)
      .values({
        id: `${TURN_ERROR_ID_PREFIX}${secondStepId}`,
        threadId: ctx.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: 'chief_turn_error',
          message: 'Coordinator quota exhausted on every account',
          provider: 'antigravity',
          model: GEMINI,
        }),
        createdAt: nowMs() - 1000,
      })
      .run();

    ctx.s.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, ctx.threadId))
      .run();
    ctx.setAccounts([account('acct-a', quotaUsage(5))]);
    sweepCoordinatorQuotaRetries(ctx.s.svc, nowMs() + 2 * HOUR_MS);

    const swept = ctx.s.db
      .select()
      .from(coordinatorInput)
      .where(
        and(eq(coordinatorInput.threadId, ctx.threadId), eq(coordinatorInput.state, 'pending')),
      )
      .all();
    expect(swept).toHaveLength(1);
    expect(swept[0]?.content).toBe(queued[0]?.content);
  });

  test('3. session handoff includes Coordinator-origin answered ask_user card while preserving Worker-origin read-only receipt', async () => {
    const ctx = setupSupervisor([
      account('acct-a', quotaUsage(10)),
      account('acct-b', quotaUsage(10)),
    ]);
    ctx.s.db
      .insert(chiefMessage)
      .values({
        id: 'u-init-1',
        threadId: ctx.threadId,
        role: 'user',
        content: 'initial turn',
        origin: 'user',
        createdAt: nowMs() - 5000,
      })
      .run();
    const r1 = await ctx.supervisor.runTurn({
      teamId: ctx.s.team.id,
      threadId: ctx.threadId,
      kind: 'user',
      prompt: 'initial turn',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });
    expect(r1.status).toBe('completed');

    const coordCard: AskUserQuestionContent = {
      kind: 'ask_user_question',
      requestId: 'ask-coord-handoff',
      questions: [
        {
          header: 'Scope',
          question: 'Include migrations?',
          options: [{ label: 'yes' }, { label: 'no' }],
        },
      ],
      status: 'answered',
      answers: [{ header: 'Scope', choices: ['yes'] }],
      answeredAt: nowMs(),
    };
    const workerCard: AskUserQuestionContent = {
      kind: 'ask_user_question',
      requestId: 'ask-worker-handoff',
      todoId: 'todo-w1',
      origin: { kind: 'worker', todoId: 'todo-w1', title: 'Fix lint' },
      questions: [{ header: 'Lint', question: 'Auto-fix?', options: [{ label: 'yes' }] }],
      status: 'answered',
      answers: [{ header: 'Lint', choices: ['yes'] }],
      answeredAt: nowMs(),
    };
    ctx.s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'ask-coord-handoff',
          threadId: ctx.threadId,
          role: 'assistant',
          content: JSON.stringify(coordCard),
          createdAt: nowMs(),
        },
        {
          id: 'ask-worker-handoff',
          threadId: ctx.threadId,
          role: 'assistant',
          content: JSON.stringify(workerCard),
          createdAt: nowMs() + 1,
        },
      ])
      .run();

    ctx.setAccounts([account('acct-a', quotaUsage(100)), account('acct-b', quotaUsage(10))]);
    const r2 = await ctx.supervisor.runTurn({
      teamId: ctx.s.team.id,
      threadId: ctx.threadId,
      kind: 'user',
      prompt: 'continue after account switch',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });
    expect(r2.status).toBe('completed');
    const handoffPrompt = ctx.prompts[1]?.prompt ?? '';
    expect(handoffPrompt).toContain('[owner answered Coordinator question:');
    expect(handoffPrompt).toContain('Scope: Include migrations?');
    expect(handoffPrompt).toContain('Scope: Include migrations? -> yes');
    expect(handoffPrompt).toContain(
      '[owner answered worker todo-w1: Lint: Auto-fix? -> yes] (read-only receipt; already delivered to Worker — do not re-ask or echo)',
    );
  });

  test('4. hot-hold ask_user answer followed by post-answer tool call continues on the next account and names the finished call', async () => {
    let ctxRef!: ReturnType<typeof setupSupervisor>;
    const stepId = 'step-post-tool-guard';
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
                requestId: 'ask-hot-guard',
                questions: [{ header: 'Run', question: 'Proceed?', options: [{ label: 'yes' }] }],
                askedFor: [stepId],
              },
            );
            answerChiefQuestion(
              {
                db: ctxRef.s.db,
                hub: ctxRef.s.hub,
                convHub: ctxRef.s.convHub,
                user: ctxRef.s.user,
              },
              ctxRef.s.team.id,
              {
                threadId: ctxRef.threadId,
                requestId: 'ask-hot-guard',
                answers: [{ header: 'Run', choices: ['yes'] }],
              },
            );
            emit({ kind: 'tool_call_ended', callId: 'tc-ask-1', result: 'ok' });
            emit({ kind: 'tool_call_started', callId: 'tc-side-effect', tool: 'bash' });
            emit({ kind: 'tool_call_ended', callId: 'tc-side-effect', result: 'ok' });
            emit({
              kind: 'turn_ended',
              outcome: { kind: 'failed', failure: 'quota', reason: '429 usage limit reached' },
            });
            return;
          }
          emit({ kind: 'text_delta', text: 'finished after the guarded step' });
          emit({ kind: 'turn_ended', outcome: { kind: 'completed' } });
        },
      },
    );
    ctxRef = ctx;
    ctx.insertRunningStep(stepId, 'Run guarded workflow');

    const res = await ctx.supervisor.runTurn({
      teamId: ctx.s.team.id,
      threadId: ctx.threadId,
      kind: 'user',
      messageId: stepId,
      prompt: 'Run guarded workflow',
      runtime: 'antigravity',
      provider: 'antigravity',
      model: GEMINI,
    });

    expect(res.status).toBe('completed');
    expect(ctx.prompts).toHaveLength(2);
    expect(ctx.prompts[1]?.prompt).toContain('[Continue this turn]');
    expect(ctx.prompts[1]?.prompt).toContain('- bash: done');
    expect(ctx.prompts[1]?.prompt).toContain(
      '[owner answered Coordinator question: Run: Proceed? -> yes]',
    );
    expect(
      threadAccountId(ctx.store, { teamId: ctx.s.team.id, threadId: ctx.threadId }, 'antigravity'),
    ).toBe('acct-b');
  });

  test('5. parked ask_user answer enqueues exactly one resumed turn with zero duplicate replay', async () => {
    const ctx = setupSupervisor([account('acct-a', quotaUsage(10))]);
    seedRoute(ctx.s, 'coordinator', { provider: 'antigravity', modelId: GEMINI });
    createOrGetQuestion(
      { db: ctx.s.db, hub: ctx.s.hub, convHub: ctx.s.convHub, user: ctx.s.user },
      {
        threadId: ctx.threadId,
        requestId: 'ask-parked-1',
        questions: [{ header: 'Release', question: 'Tag v2?', options: [{ label: 'yes' }] }],
        askedFor: ['step-parked-orig'],
        parked: true,
      },
    );

    const answered = answerChiefQuestion(
      { db: ctx.s.db, hub: ctx.s.hub, convHub: ctx.s.convHub, user: ctx.s.user },
      ctx.s.team.id,
      {
        threadId: ctx.threadId,
        requestId: 'ask-parked-1',
        answers: [{ header: 'Release', choices: ['yes'] }],
      },
    );
    expect(answered.status).toBe('answered');
    expect(answered.parkedAt).toBeTypeOf('number');

    const pending = ctx.s.db
      .select()
      .from(coordinatorInput)
      .where(
        and(eq(coordinatorInput.threadId, ctx.threadId), eq(coordinatorInput.state, 'pending')),
      )
      .all();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.content).toContain('The user has answered your earlier questions:');
    expect(pending[0]?.content).toContain('Release: Tag v2?');
    expect(pending[0]?.content).toContain('Answer: yes');
    const card = askQuestionContentOf(
      ctx.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-parked-1')).get()
        ?.content,
    );
    expect(card?.status).toBe('answered');
  });
});
