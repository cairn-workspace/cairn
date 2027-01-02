import { compactionThresholdsForRole } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  compactionWindow,
  modelCacheTtlMs,
} from '../src/runtime/conversations/compaction-window.js';
import {
  composeRoleHandoffBrief,
  decideRoleCompactionRoute,
} from '../src/runtime/conversations/role-compaction.js';
import { estimateLastTurnCacheUsage } from '../src/runtime/oar/oar-handoff-facts.js';
import { WorkerCompactionEngine } from '../src/runtime/oar/worker-compaction.js';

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

  test('single route decision and single Brief composer (no resume_then_idle_compact middle state)', () => {
    expect(
      decideRoleCompactionRoute({
        role: 'worker',
        trigger: 'context_threshold',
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
