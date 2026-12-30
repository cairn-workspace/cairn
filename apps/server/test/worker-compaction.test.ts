import { compactionThresholdsForRole } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { chiefMessage, chiefThread, project, session, team, todo, user } from '../src/db/schema.js';
import {
  armRoleIdlePreTtlCompaction,
  compactionWindow,
  evaluatePreTtlIdleCompaction,
  modelCacheTtlMs,
} from '../src/runtime/conversations/compaction-window.js';
import {
  composeRoleHandoffBrief,
  decideRoleCompactionRoute,
} from '../src/runtime/conversations/role-compaction.js';
import {
  OAR_QUESTION_SESSION_PREFIX,
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
} from '../src/services/oar/oar-card-markers.js';
import { estimateLastTurnCacheUsage } from '../src/services/oar/oar-handoff-facts.js';
import {
  isWorkerAwaitingHumanInput,
  WorkerCompactionEngine,
} from '../src/services/oar/worker-compaction.js';
import { enqueueOarWorkerFollowup } from '../src/services/oar/worker-dispatch-followup-store.js';

const cleanups: Array<() => void> = [];
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe('Single-source role compaction thresholds', () => {
  test('public role interface keeps Coordinator exact thresholds and sets Worker shadow trigger to 70%', () => {
    expect(compactionThresholdsForRole('coordinator', 500_000).shadowAt).toBe(300_000);
    expect(compactionThresholdsForRole('coordinator', 1_000_000).shadowAt).toBe(367_000);
    expect(compactionWindow(200_000).backgroundAt).toBe(
      compactionThresholdsForRole('coordinator', 200_000).backgroundAt,
    );

    const worker = compactionThresholdsForRole('worker', 500_000);
    expect(worker.shadowAt).toBe(350_000);
    expect(worker.backgroundAt).toBe(400_000);
    expect(worker.blockingAt).toBe(500_000 - 16_384);
    expect(compactionThresholdsForRole('worker', 1_000_000).shadowAt).toBe(700_000);

    // Public interface allows per-role overrides without touching the other role.
    const workerOverride = compactionThresholdsForRole('worker', 500_000, {
      overrides: { shadowRatio: 0.6 },
    });
    expect(workerOverride.shadowAt).toBe(300_000);
    expect(compactionThresholdsForRole('coordinator', 500_000).shadowAt).toBe(300_000);
  });

  test('idle_pre_ttl is enabled by default for both roles through one eligibility function', () => {
    const base = { ttlMs: 3_600_000, contextTokens: 80_000, cacheRead: 10_000 };
    expect(evaluatePreTtlIdleCompaction({ ...base, role: 'coordinator' }).eligible).toBe(true);
    expect(evaluatePreTtlIdleCompaction({ ...base, role: 'worker' }).eligible).toBe(true);
    expect(compactionThresholdsForRole('worker', 500_000).idlePreTtl.enabled).toBe(true);
    expect(compactionThresholdsForRole('coordinator', 500_000).idlePreTtl.enabled).toBe(true);
    expect(
      evaluatePreTtlIdleCompaction({
        ...base,
        role: 'worker',
        overrides: { idlePreTtlEnabled: false },
      }),
    ).toMatchObject({ eligible: false, reason: 'disabled' });
  });

  test('armRoleIdlePreTtlCompaction is one shared timer function honoring isStillIdle for both roles', async () => {
    for (const role of ['coordinator', 'worker'] as const) {
      let fired = 0;
      const armed = armRoleIdlePreTtlCompaction({
        role,
        ttlMs: 3_600_000,
        contextTokens: 90_000,
        cacheRead: 2_000,
        delayOverrideMs: 20,
        isStillIdle: () => role === 'coordinator',
        onFire: () => {
          fired += 1;
        },
      });
      expect(armed.timer).not.toBeNull();
      if (role === 'coordinator') {
        await waitFor(() => fired === 1);
        expect(fired).toBe(1);
      } else {
        await new Promise((r) => setTimeout(r, 60));
        expect(fired).toBe(0);
      }
      if (armed.timer !== null) clearTimeout(armed.timer);
    }
  });

  test('single route decision and single Brief composer (no resume_then_idle_compact middle state)', () => {
    expect(
      decideRoleCompactionRoute({
        role: 'worker',
        trigger: 'idle_pre_ttl',
        currentExhausted: false,
        nativeCompactAvailable: true,
        manualCompactionSupported: true,
      }),
    ).toBe('handoff');
    expect(
      decideRoleCompactionRoute({
        role: 'worker',
        trigger: 'account_switch',
        currentExhausted: false,
        nativeCompactAvailable: true,
        manualCompactionSupported: true,
      }),
    ).toBe('handoff');
    expect(
      decideRoleCompactionRoute({
        role: 'worker',
        trigger: 'context_threshold',
        currentExhausted: true,
        nativeCompactAvailable: true,
        manualCompactionSupported: true,
      }),
    ).toBe('handoff');

    const composed = composeRoleHandoffBrief({
      goal: 'Ship the feature',
      rawSummaryText: 'Completed auth wiring',
      fallbackBrief: 'FALLBACK',
      incrementalTurnsText:
        '[Incremental turns during shadow compaction]\nUser: use port 9000\n[End incremental turns]',
      maxChars: 20_000,
    });
    expect(composed.summaryKind).toBe('native');
    expect(composed.brief).toContain('Original task request:');
    expect(composed.brief).toContain('Ship the feature');
    expect(composed.brief).toContain('Completed auth wiring');
    expect(composed.brief).toContain('use port 9000');

    const fallback = composeRoleHandoffBrief({
      goal: 'Ship the feature',
      rawSummaryText: null,
      fallbackBrief: 'FALLBACK',
      incrementalTurnsText: 'LATEST-TURN-DETAIL',
      maxChars: 20_000,
    });
    expect(fallback.summaryKind).toBe('deterministic');
    expect(fallback.brief).toContain('FALLBACK');
    expect(fallback.brief).toContain('LATEST-TURN-DETAIL');
  });
});

describe('WorkerCompactionEngine (shadow 70%, incremental turns, idle_pre_ttl)', () => {
  function makeEngine(
    overrides: Partial<ConstructorParameters<typeof WorkerCompactionEngine>[0]> = {},
  ) {
    let contextTokens = 340_000;
    let idle = true;
    let applied = 0;
    const appliedBriefs: string[] = [];
    const appliedTriggers: string[] = [];
    const summarizeSpy = vi.fn(async () => 'SUMMARY-OF-PRIOR-WORK');
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens,
        contextWindow: 500_000,
        cacheRead: 0,
        ttlMs: null,
        model: 'antigravity/gemini-3-pro',
      }),
      buildHandoffInput: async () => ({
        goal: 'Original owner goal',
        tail: 'recent progress',
        diffStat: '(diff unavailable)',
        rateLimitLine: 'context threshold',
        fallbackBrief: 'DETERMINISTIC-BRIEF',
      }),
      summarize: summarizeSpy,
      readIncrementalTurns: () => [
        {
          prompt: 'Remember NEW-PORT-7788',
          assistantText: 'Will bind 7788',
          completedAt: Date.now(),
        },
      ],
      isIdleForEpoch: () => idle,
      applyHandoff: async (input) => {
        applied += 1;
        appliedBriefs.push(input.brief);
        appliedTriggers.push(input.trigger);
        return true;
      },
      ...overrides,
    });
    cleanups.push(() => engine.dispose());
    return {
      engine,
      summarizeSpy,
      appliedBriefs,
      appliedTriggers,
      counts: () => applied,
      setContext: (tokens: number) => {
        contextTokens = tokens;
      },
      setIdle: (v: boolean) => {
        idle = v;
      },
    };
  }

  test('triggers shadow preparation at 70% (350K of 500K) and not below; includes incremental turns and never applies while busy', async () => {
    const h = makeEngine();
    h.setContext(349_999);
    h.engine.onStatus('s1', 'warm_idle', 1);
    expect(h.engine.inspect('s1').state).toBe('idle');
    expect(h.summarizeSpy).not.toHaveBeenCalled();

    h.setContext(350_000);
    h.engine.onStatus('s1', 'warm_idle', 1);
    expect(h.engine.inspect('s1').state).toBe('preparing');

    // While summary is running, session leaves idle (turn running): must NOT apply.
    h.setIdle(false);
    h.engine.onStatus('s1', 'active', 1);
    await waitFor(() => h.engine.inspect('s1').state === 'ready');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.counts()).toBe(0);

    // Turn finishes back into warm_idle -> applies once with summary + incremental turns.
    h.setIdle(true);
    h.engine.onStatus('s1', 'warm_idle', 1);
    await waitFor(() => h.counts() === 1);
    expect(h.counts()).toBe(1);
    expect(h.appliedTriggers[0]).toBe('context_threshold');
    const brief = h.appliedBriefs[0] ?? '';
    expect(brief).toContain('Original task request:');
    expect(brief).toContain('SUMMARY-OF-PRIOR-WORK');
    expect(brief).toContain('Remember NEW-PORT-7788');
    expect(brief).toContain('Incremental turns');

    // Loop guard: still-high context right after apply does not immediately re-compact.
    h.engine.onStatus('s1', 'warm_idle', 2);
    await waitFor(() => h.counts() === 1);
    expect(h.counts()).toBe(1);
  });

  test('runs worker idle_pre_ttl via shared timer when idle and never on rate_limited sessions', async () => {
    let contextTokens = 120_000;
    let ttlMs: number | null = 3_600_000;
    const appliedTriggers: string[] = [];
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens,
        contextWindow: 500_000,
        cacheRead: 5_000,
        ttlMs,
        model: 'claude/sonnet',
      }),
      buildHandoffInput: async () => ({
        goal: 'Idle task',
        tail: 'idle progress',
        diffStat: 'clean',
        rateLimitLine: 'idle pre-ttl',
        fallbackBrief: 'IDLE-FALLBACK',
      }),
      readIncrementalTurns: () => [],
      isIdleForEpoch: (_id, runEpoch) => runEpoch === 1,
      shouldArmIdlePreTtl: () => true,
      applyHandoff: async (input) => {
        appliedTriggers.push(input.trigger);
        return true;
      },
      preTtlIdleDelayOverrideMs: 25,
    });
    cleanups.push(() => engine.dispose());

    engine.onStatus('s-idle', 'warm_idle', 1);
    expect(engine.inspect('s-idle').hasIdleTimer).toBe(true);
    await waitFor(() => appliedTriggers.length >= 1);
    expect(appliedTriggers).toEqual(['idle_pre_ttl']);

    // Short 5m TTL (below 1h floor) never arms idle timer.
    ttlMs = 5 * 60_000;
    contextTokens = 200_000;
    engine.onStatus('s-short-ttl', 'warm_idle', 1);
    expect(engine.inspect('s-short-ttl').hasIdleTimer).toBe(false);

    // rate_limited status never prepares or applies.
    engine.onStatus('s-limited', 'rate_limited', 1);
    expect(engine.inspect('s-limited').state).toBe('idle');
  });

  test('aborts preparing slot if session becomes rate_limited before summary finishes', async () => {
    let releaseSummary: (() => void) | undefined;
    const summaryGate = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    const applied = vi.fn(async () => true);
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 400_000,
        contextWindow: 500_000,
        cacheRead: 0,
        ttlMs: null,
        model: null,
      }),
      buildHandoffInput: async () => ({
        goal: 'g',
        tail: 't',
        diffStat: 'd',
        rateLimitLine: 'r',
        fallbackBrief: 'F',
      }),
      summarize: async () => {
        await summaryGate;
        return 'LATE-SUMMARY';
      },
      readIncrementalTurns: () => [],
      isIdleForEpoch: () => true,
      applyHandoff: applied,
    });
    cleanups.push(() => engine.dispose());

    engine.onStatus('s-abort', 'warm_idle', 1);
    expect(engine.inspect('s-abort').state).toBe('preparing');
    engine.onStatus('s-abort', 'rate_limited', 1);
    releaseSummary?.();
    await new Promise((r) => setTimeout(r, 60));
    expect(engine.inspect('s-abort').state).toBe('idle');
    expect(applied).not.toHaveBeenCalled();
  });
});

describe('Pre-merge audit regressions (TTL parity, late turns, boundary ordering)', () => {
  test('modelCacheTtlMs and estimateLastTurnCacheUsage compute per-turn cache deltas so 1h-tier idle_pre_ttl actually arms', () => {
    const records = [
      {
        id: 'u1',
        kind: 'assistant',
        at: 1_700_000_000_000,
        payload: {
          tokens: { input: 100, output: 20, cacheRead: 100, cacheWrite: 500, cacheWrite1h: 400 },
          context: { tokens: 80_000, contextWindow: 200_000 },
          model: 'claude-code/sonnet',
        },
      },
      {
        id: 'u2',
        kind: 'assistant',
        at: 1_700_000_100_000,
        payload: {
          tokens: { input: 200, output: 40, cacheRead: 150, cacheWrite: 700, cacheWrite1h: 650 },
          context: { tokens: 90_000, contextWindow: 200_000 },
          model: 'claude-code/sonnet',
        },
      },
    ];
    const store = { readAll: () => records as never };
    const snap = estimateLastTurnCacheUsage(store as never, 's-cache');
    expect(snap.cacheRead).toBe(50);
    expect(snap.cacheWrite).toBe(200);
    expect(snap.cacheWrite1h).toBe(250);
    expect(snap.contextTokens).toBe(90_000);

    const ttl = modelCacheTtlMs({
      model: snap.model,
      cacheWrite: snap.cacheWrite,
      cacheWrite1h: snap.cacheWrite1h,
    });
    expect(ttl).toBe(3_600_000);
    expect(
      evaluatePreTtlIdleCompaction({
        role: 'worker',
        ttlMs: ttl,
        contextTokens: snap.contextTokens,
        cacheRead: snap.cacheRead,
      }).eligible,
    ).toBe(true);

    const coldRecords = [
      ...records,
      {
        id: 'u3',
        kind: 'assistant',
        at: 1_700_000_200_000,
        payload: {
          tokens: { input: 50, output: 10, cacheRead: 150, cacheWrite: 700, cacheWrite1h: 650 },
          context: { tokens: 95_000, contextWindow: 200_000 },
          model: 'claude-code/sonnet',
        },
      },
    ];
    const coldSnap = estimateLastTurnCacheUsage(
      { readAll: () => coldRecords as never } as never,
      's-cold',
    );
    expect(coldSnap.cacheRead).toBe(0);
  });

  test('includes turns that arrive after initial preparation while waiting in ready', async () => {
    let sweepCount = 0;
    const appliedBriefs: string[] = [];
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 360_000,
        contextWindow: 500_000,
        cacheRead: null,
        ttlMs: null,
        model: null,
      }),
      buildHandoffInput: async (_id, boundaryAtMs) => {
        expect(typeof boundaryAtMs).toBe('number');
        return {
          goal: 'goal',
          tail: 'tail',
          diffStat: 'd',
          rateLimitLine: 'r',
          fallbackBrief: 'F',
        };
      },
      readIncrementalTurns: () => {
        sweepCount += 1;
        if (sweepCount === 1) return [];
        return [
          {
            prompt: 'LATE-TURN-ARRIVED-WHILE-READY',
            assistantText: 'applied late detail',
            completedAt: Date.now(),
          },
        ];
      },
      isIdleForEpoch: () => true,
      applyHandoff: async (input) => {
        appliedBriefs.push(input.brief);
        return true;
      },
    });
    cleanups.push(() => engine.dispose());

    engine.onStatus('s-late', 'warm_idle', 1);
    await waitFor(() => appliedBriefs.length === 1);
    expect(appliedBriefs).toHaveLength(1);
    expect(appliedBriefs[0]).toContain('LATE-TURN-ARRIVED-WHILE-READY');
  });
});

describe('Worker idle_pre_ttl gating for completed warm_idle vs needs_input (#8559)', () => {
  test('skips idle_pre_ttl for completed warm_idle workers and fires for needs_input workers and Coordinator', async () => {
    const applied: Array<{ sessionId: string; trigger: string }> = [];
    const awaitingInput = new Set<string>(['s-needs-input']);
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 120_000,
        contextWindow: 500_000,
        cacheRead: 5_000,
        ttlMs: 3_600_000,
        model: 'claude/sonnet',
      }),
      buildHandoffInput: async () => ({
        goal: 'Task',
        tail: 'progress',
        diffStat: 'clean',
        rateLimitLine: '',
        fallbackBrief: 'FALLBACK',
      }),
      readIncrementalTurns: () => [],
      isIdleForEpoch: () => true,
      shouldArmIdlePreTtl: (id) => awaitingInput.has(id),
      applyHandoff: async (input) => {
        applied.push({ sessionId: input.sessionId, trigger: input.trigger });
        return true;
      },
      preTtlIdleDelayOverrideMs: 25,
    });
    cleanups.push(() => engine.dispose());

    engine.onStatus('s-completed', 'warm_idle', 1);
    expect(engine.inspect('s-completed').hasIdleTimer).toBe(false);

    engine.onStatus('s-needs-input', 'warm_idle', 1);
    expect(engine.inspect('s-needs-input').hasIdleTimer).toBe(true);

    await waitFor(() => applied.length === 1);
    await new Promise((r) => setTimeout(r, 40));
    expect(applied).toEqual([{ sessionId: 's-needs-input', trigger: 'idle_pre_ttl' }]);

    let coordFired = 0;
    const coordArmed = armRoleIdlePreTtlCompaction({
      role: 'coordinator',
      ttlMs: 3_600_000,
      contextTokens: 120_000,
      cacheRead: 5_000,
      delayOverrideMs: 20,
      isStillIdle: () => true,
      onFire: () => {
        coordFired += 1;
      },
    });
    if (coordArmed.timer !== null) cleanups.push(() => clearTimeout(coordArmed.timer!));
    expect(coordArmed.timer).not.toBeNull();
    await waitFor(() => coordFired === 1);
    expect(coordFired).toBe(1);
  });

  test('cancels idle_pre_ttl firing if a needs_input worker completes before timer fires', async () => {
    let awaiting = true;
    const applied: string[] = [];
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 120_000,
        contextWindow: 500_000,
        cacheRead: 5_000,
        ttlMs: 3_600_000,
        model: 'claude/sonnet',
      }),
      buildHandoffInput: async () => ({
        goal: 'Task',
        tail: 'progress',
        diffStat: 'clean',
        rateLimitLine: '',
        fallbackBrief: 'FALLBACK',
      }),
      readIncrementalTurns: () => [],
      isIdleForEpoch: () => true,
      shouldArmIdlePreTtl: () => awaiting,
      applyHandoff: async (input) => {
        applied.push(input.trigger);
        return true;
      },
      preTtlIdleDelayOverrideMs: 40,
    });
    cleanups.push(() => engine.dispose());

    engine.onStatus('s-race', 'warm_idle', 1);
    expect(engine.inspect('s-race').hasIdleTimer).toBe(true);
    awaiting = false;
    await new Promise((r) => setTimeout(r, 70));
    expect(applied).toEqual([]);
  });

  test('isWorkerAwaitingHumanInput matches needs_input todos and pending AskUserQuestion cards but not done or waiting_merge', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(user).values({ id: 'u1', displayName: 'U1' }).run();
    db.insert(team).values({ id: 't1', name: 'T1', createdAt: now }).run();
    db.insert(project).values({ id: 'p1', teamId: 't1', name: 'P1' }).run();
    db.insert(chiefThread)
      .values({
        id: 'th1',
        chiefId: 'ch1',
        teamId: 't1',
        userId: 'u1',
        title: 'Main',
        sessionId: 'cs1',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    let seq = 1;
    const insertWorker = (
      id: string,
      phase?: 'done' | 'waiting_merge' | 'needs_input',
      archivedAt: number | null = null,
    ) => {
      db.insert(session)
        .values({
          id,
          teamId: 't1',
          kind: 'worker',
          runtime: 'claude',
          status: 'warm_idle',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (phase !== undefined) {
        db.insert(todo)
          .values({
            id: `todo-${id}`,
            teamId: 't1',
            projectId: 'p1',
            seqNum: seq++,
            title: id,
            phase,
            phaseAt: now,
            latestBuildId: id,
            archivedAt,
          })
          .run();
      }
    };

    insertWorker('w-done', 'done');
    insertWorker('w-merge', 'waiting_merge');
    insertWorker('w-archived', 'needs_input', now);
    insertWorker('w-unlinked');
    insertWorker('w-needs-input', 'needs_input');
    insertWorker('w-ask-user', 'done');
    insertWorker('w-followup', 'done');
    enqueueOarWorkerFollowup(db, {
      sessionId: 'w-followup',
      teamId: 't1',
      machineId: 'm1',
      clientMessageId: `${QUESTION_ANSWER_FOLLOWUP_PREFIX}req-followup-1`,
      text: 'Proceed with option A',
    });

    db.insert(chiefMessage)
      .values({
        id: 'req-ask-1',
        threadId: 'th1',
        role: 'assistant',
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'req-ask-1',
          status: 'pending',
          answers: null,
          askedFor: [`${OAR_QUESTION_SESSION_PREFIX}w-ask-user`],
          questions: [
            {
              header: 'Choice',
              question: 'Pick one',
              options: [
                { label: 'A', description: 'Option A' },
                { label: 'B', description: 'Option B' },
              ],
              multiSelect: false,
            },
          ],
        }),
        createdAt: now,
      })
      .run();

    expect(isWorkerAwaitingHumanInput(db, 'w-done')).toBe(false);
    expect(isWorkerAwaitingHumanInput(db, 'w-merge')).toBe(false);
    expect(isWorkerAwaitingHumanInput(db, 'w-archived')).toBe(false);
    expect(isWorkerAwaitingHumanInput(db, 'w-unlinked')).toBe(false);
    expect(isWorkerAwaitingHumanInput(db, 'w-needs-input')).toBe(true);
    expect(isWorkerAwaitingHumanInput(db, 'w-ask-user')).toBe(true);
    expect(isWorkerAwaitingHumanInput(db, 'w-followup')).toBe(true);
  });

  test('defaults shouldArmIdlePreTtl to false when omitted so warm_idle does not arm', () => {
    const engine = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 120_000,
        contextWindow: 500_000,
        cacheRead: 5_000,
        ttlMs: 3_600_000,
        model: 'claude/sonnet',
      }),
      buildHandoffInput: async () => ({
        goal: 'Task',
        tail: 'progress',
        diffStat: 'clean',
        rateLimitLine: '',
        fallbackBrief: 'FALLBACK',
      }),
      readIncrementalTurns: () => [],
      isIdleForEpoch: () => true,
      applyHandoff: async () => true,
      preTtlIdleDelayOverrideMs: 40,
    });
    cleanups.push(() => engine.dispose());

    engine.onStatus('s-default', 'warm_idle', 1);
    expect(engine.inspect('s-default').hasIdleTimer).toBe(false);
  });
});
