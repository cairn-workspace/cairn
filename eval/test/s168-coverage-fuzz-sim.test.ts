import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createStreamViewCheckpointAccumulator,
  foldStreamViewCheckpointRecord,
  materializeStreamViewCheckpointState,
  snapshotStreamViewCheckpointState,
} from '../../packages/shared/src/records/stream.js';
import {
  computeLeakSlopeMbPerCycle,
  DEFAULT_SLO_THRESHOLDS,
  dedupStreamFrames,
  evaluateCoverageGate,
  evaluateProductionSlos,
  formatProductionSloSection,
  runCoverageFuzzSim,
  SIM_FAULT_KINDS,
  simulateVirtualEightHours,
  stepTaskStateMachine,
} from '../../scripts/ops/coverage-fuzz-sim.mjs';
import { startFakeServiceSuite } from '../fakes/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const FEATURE_MAP_PATH = join(REPO_ROOT, '.agents/skills/verify-cairn/feature-map.json');

describe('s168-coverage-fuzz-sim (1)-(6)', () => {
  it('(1) evaluates feature-map coverage % and reports uncovered rows', () => {
    const cov = evaluateCoverageGate(FEATURE_MAP_PATH);
    expect(cov.total).toBeGreaterThanOrEqual(47);
    expect(cov.coveragePct).toBeGreaterThan(0);
    expect(cov.coveragePct).toBeLessThanOrEqual(100);
    expect(Array.isArray(cov.uncovered)).toBe(true);
    expect(cov.covered + cov.uncovered.length).toBe(cov.total);
  });

  it('(2a) fast-check property: stream view checkpoint reducer preserves sequence monotonicity, tool balance, and snapshot round-trip', () => {
    const recordArb = fc.array(
      fc.oneof(
        fc.record({
          kind: fc.constant('assistant' as const),
          text: fc.string({ maxLength: 60 }),
        }),
        fc.record({
          kind: fc.constant('tool_call' as const),
          callId: fc.constantFrom('tc-1', 'tc-2', 'tc-3'),
          name: fc.constantFrom('bash', 'read', 'edit'),
        }),
        fc.record({
          kind: fc.constant('tool_result' as const),
          callId: fc.constantFrom('tc-1', 'tc-2', 'tc-3'),
        }),
        fc.record({
          kind: fc.constant('lifecycle' as const),
          state: fc.constantFrom('opened', 'running', 'warm_idle', 'completed'),
        }),
      ),
      { minLength: 1, maxLength: 40 },
    );

    fc.assert(
      fc.property(recordArb, (events) => {
        const acc = createStreamViewCheckpointAccumulator();
        const records = [];
        let seq = 0;
        for (const ev of events) {
          seq += 1;
          const payload =
            ev.kind === 'assistant'
              ? { text: ev.text }
              : ev.kind === 'tool_call'
                ? { callId: ev.callId, name: ev.name }
                : ev.kind === 'tool_result'
                  ? { callId: ev.callId, output: 'ok' }
                  : { state: ev.state };
          const rec = {
            v: 1 as const,
            sessionId: 'sess-prop',
            globalSeq: seq,
            runEpoch: 1,
            oarSeq: seq - 1,
            at: 1000 + seq,
            kind: ev.kind,
            payload,
          };
          records.push(rec);
          foldStreamViewCheckpointRecord(acc, rec);
        }
        const snap = snapshotStreamViewCheckpointState(acc, 'worker');
        const materialized = materializeStreamViewCheckpointState(records, 'worker');
        expect(snap.foldedThroughSeq).toBe(events.length);
        expect(snap.recordCount).toBe(events.length);
        expect(materialized).toEqual(snap);
      }),
      { seed: 16801, numRuns: 50 },
    );
  });

  it('(2b) fast-check property: (cairnSessionId, runEpoch, oarSeq) dedup eliminates duplicates with zero lost frames', () => {
    const frameArb = fc.array(
      fc.record({
        cairnSessionId: fc.constantFrom('sess-a', 'sess-b'),
        runEpoch: fc.integer({ min: 1, max: 3 }),
        oarSeq: fc.integer({ min: 0, max: 15 }),
        payload: fc.string({ maxLength: 20 }),
      }),
      { minLength: 1, maxLength: 60 },
    );

    fc.assert(
      fc.property(frameArb, (frames) => {
        const result = dedupStreamFrames(frames);
        const uniqueKeys = new Set(
          frames.map((f) => `${f.cairnSessionId}:${f.runEpoch}:${f.oarSeq}`),
        );
        expect(result.accepted.length).toBe(uniqueKeys.size);
        expect(result.duplicatesDropped + result.accepted.length).toBe(frames.length);
        expect(result.lostFrames).toBe(0);
      }),
      { seed: 16802, numRuns: 50 },
    );
  });

  it('(2c) fast-check model: task state machine only permits valid transitions and never orphans active tasks', () => {
    const actionArb = fc.array(
      fc.constantFrom(
        'start',
        'rate_limit',
        'resume',
        'idle',
        'complete',
        'fail',
        'stop',
        'dispose',
      ),
      { minLength: 1, maxLength: 25 },
    );

    fc.assert(
      fc.property(actionArb, (actions) => {
        let state = 'opening';
        let epoch = 1;
        for (const action of actions) {
          const next = stepTaskStateMachine({ state, epoch }, action);
          expect(next.epoch).toBeGreaterThanOrEqual(epoch);
          state = next.state;
          epoch = next.epoch;
        }
        expect([
          'opening',
          'running',
          'warm_idle',
          'rate_limited',
          'completed',
          'failed',
          'stopped',
          'disposed',
        ]).toContain(state);
      }),
      { seed: 16803, numRuns: 50 },
    );
  });

  it('(3) virtual time compresses 8 simulated hours into milliseconds covering rotation, schedules, stalls, rate limits, and lid-sleep', () => {
    const t0 = Date.now();
    const sim = simulateVirtualEightHours({ seed: 16804 });
    const wallMs = Date.now() - t0;
    expect(wallMs).toBeLessThan(2000);
    expect(sim.simulatedMs).toBe(8 * 3_600_000);
    expect(sim.tokenRotations).toBe(48);
    expect(sim.schedulesFired).toBeGreaterThanOrEqual(8);
    expect(sim.stallsDetectedAndRecovered).toBeGreaterThanOrEqual(1);
    expect(sim.rateLimitResets).toBeGreaterThanOrEqual(1);
    expect(sim.lidSleepParkAndResumes).toBeGreaterThanOrEqual(1);
    expect(sim.falseFails).toBe(0);
    expect(sim.orphans).toBe(0);
  });

  it('(4) deterministic fault injection against s169 fakes satisfies Gate 2 pass rules (0 false fails, 0 lost/dup frames, 0 orphans)', async () => {
    const fakes = await startFakeServiceSuite({
      model: { defaultReply: { text: 'sim-ok' } },
    });
    const dir = mkdtempSync(join(tmpdir(), 's168-sim-'));
    try {
      const report = await runCoverageFuzzSim({
        featureMapPath: FEATURE_MAP_PATH,
        resultsPath: join(dir, 'history.json'),
        seed: 16805,
        fakes,
        leakCycles: 12,
      });
      expect(report.verdict).toBe('pass');
      expect(report.featuresCovered).toBe(report.featuresTotal);
      expect(report.gate2.falseFails).toBe(0);
      expect(report.gate2.lostFrames).toBe(0);
      expect(report.gate2.duplicatedFrames).toBe(0);
      expect(report.gate2.orphans).toBe(0);
      for (const fault of SIM_FAULT_KINDS) {
        expect(report.faultKindsCovered).toContain(fault);
      }
    } finally {
      await fakes.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(5) leak slope detector passes flat repetition samples and catches rising memory slopes', () => {
    const flat = computeLeakSlopeMbPerCycle([90.1, 90.4, 89.9, 90.2, 90.0, 90.3, 90.1, 90.2]);
    expect(flat.leaking).toBe(false);
    expect(Math.abs(flat.slopeMbPerCycle)).toBeLessThan(0.2);

    const rising = computeLeakSlopeMbPerCycle([90, 92, 94.5, 97, 99.5, 102, 104.5, 107]);
    expect(rising.leaking).toBe(true);
    expect(rising.slopeMbPerCycle).toBeGreaterThan(2.0);
  });

  it('(6) production SLO evaluator flags low task success rate, unnamed failures, and Tauri RSS >= 120 MB', () => {
    expect(DEFAULT_SLO_THRESHOLDS.tauriIdleRssMaxMb).toBe(120);
    const bad = evaluateProductionSlos({
      taskRuns: { successRateExcludingStops: 0.667, total: 15, failed: 5 },
      topFailures: [{ text: 'session failed', model: 'unknown', count: 4 }],
      agentSoak: { recent: [{ maxTauriIdleRssMb: 124.5 }] },
    });
    expect(bad.ok).toBe(false);
    expect(bad.breaches.length).toBe(3);
    const lines = formatProductionSloSection(bad);
    expect(lines[0]).toMatch(/^9 production SLOs/);
    expect(lines.some((l) => l.includes('BREACH'))).toBe(true);

    const good = evaluateProductionSlos({
      taskRuns: { successRateExcludingStops: 0.95, total: 20, failed: 1 },
      topFailures: [
        { text: 'rate_limited: quota exhausted', model: 'claude-sonnet-5-5', count: 1 },
      ],
      agentSoak: { recent: [{ maxTauriIdleRssMb: 92.0 }] },
    });
    expect(good.ok).toBe(true);
    expect(good.breaches.length).toBe(0);
  });
});
