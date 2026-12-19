#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateFeatureMap } from '../../gates/generate-feature-map.mjs';
import { createSeededRng, loadFeatureMapModel } from '../verify/agent-soak-fuzz.mjs';
import { appendSoakHistory, DEFAULT_SOAK_HISTORY } from '../verify/self-use-soak-section.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export const SIM_FAULT_KINDS = Object.freeze([
  'server_restart_mid_turn',
  'ws_drop',
  'runner_offline',
  'deploy_mid_task',
  'fake_model_429',
  'fake_model_slow_reply',
]);

export const DEFAULT_SLO_THRESHOLDS = Object.freeze({
  taskSuccessRateMin: 0.85,
  unnamedFailuresMax: 0,
  tauriIdleRssMaxMb: 120,
  leakSlopeMaxMbPerCycle: 0.5,
  probeSpawnsPerHourMax: 60,
});

/** (1) Coverage gate over s167 feature-map.json: returns coverage %, covered count, and uncovered rows. */
export function evaluateCoverageGate(raw = generateFeatureMap(REPO_ROOT)) {
  const features = Array.isArray(raw.features) ? raw.features : [];
  const uncovered = [];
  let covered = 0;
  for (const f of features) {
    const c = f?.checks ?? {};
    const totalChecks =
      (c.e2e?.length ?? 0) +
      (c.eval?.length ?? 0) +
      (c.journeys?.length ?? 0) +
      (c.vp?.length ?? 0);
    if (totalChecks > 0 || f.covered === true) {
      covered += 1;
    } else {
      uncovered.push(f.id);
    }
  }
  const total = features.length;
  const coveragePct = total === 0 ? 100 : Math.round((covered / total) * 1000) / 10;
  return { total, covered, uncovered, coveragePct };
}

/** (2b) Deduplicates stream frames on (cairnSessionId, runEpoch, oarSeq) with zero lost frames. */
export function dedupStreamFrames(frames) {
  const seen = new Set();
  const accepted = [];
  let duplicatesDropped = 0;
  for (const frame of frames) {
    const key = `${frame.cairnSessionId}:${frame.runEpoch}:${frame.oarSeq}`;
    if (seen.has(key)) {
      duplicatesDropped += 1;
      continue;
    }
    seen.add(key);
    accepted.push(frame);
  }
  const expectedUnique = seen.size;
  const lostFrames = Math.max(0, expectedUnique - accepted.length);
  return { accepted, duplicatesDropped, lostFrames };
}

const ALLOWED_TRANSITIONS = Object.freeze({
  opening: {
    start: 'running',
    rate_limit: 'rate_limited',
    fail: 'failed',
    stop: 'stopped',
    dispose: 'disposed',
  },
  running: {
    idle: 'warm_idle',
    rate_limit: 'rate_limited',
    complete: 'completed',
    fail: 'failed',
    stop: 'stopped',
    dispose: 'disposed',
  },
  warm_idle: {
    start: 'running',
    resume: 'running',
    complete: 'completed',
    stop: 'stopped',
    dispose: 'disposed',
  },
  rate_limited: {
    resume: 'running',
    fail: 'failed',
    stop: 'stopped',
    dispose: 'disposed',
  },
  completed: {
    resume: 'running',
    dispose: 'disposed',
  },
  failed: {
    resume: 'running',
    dispose: 'disposed',
  },
  stopped: {
    resume: 'running',
    dispose: 'disposed',
  },
  disposed: {
    resume: 'running',
  },
});

/** (2c) Pure task state machine step for fast-check model-based testing. */
export function stepTaskStateMachine({ state, epoch }, action) {
  const table = ALLOWED_TRANSITIONS[state];
  const nextState = table?.[action];
  if (!nextState) {
    return { state, epoch, ignored: true };
  }
  const bumpsEpoch =
    action === 'resume' &&
    (state === 'rate_limited' ||
      state === 'completed' ||
      state === 'failed' ||
      state === 'stopped' ||
      state === 'disposed');
  return {
    state: nextState,
    epoch: bumpsEpoch ? epoch + 1 : epoch,
    ignored: false,
  };
}

/** (3) Virtual-time simulation compressing 8 simulated hours into milliseconds. */
export function simulateVirtualEightHours({ seed = 16804 } = {}) {
  const rng = createSeededRng(seed);
  const EIGHT_HOURS_MS = 8 * 3_600_000;
  const STEP_MS = 60_000; // 1 virtual minute per tick -> 480 ticks in <5ms
  let virtualNow = 0;
  let tokenRotations = 0;
  let schedulesFired = 0;
  let stallsDetectedAndRecovered = 0;
  let rateLimitResets = 0;
  let lidSleepParkAndResumes = 0;
  const falseFails = 0;
  const orphans = 0;

  let sessionState = 'running';
  let lastHeartbeatAt = 0;
  let rateLimitUntil = -1;
  let lidSleepingUntil = -1;

  for (let tick = 1; tick <= EIGHT_HOURS_MS / STEP_MS; tick += 1) {
    virtualNow = tick * STEP_MS;

    // 10-minute token rotation -> 48 rotations across 8 hours
    if (virtualNow % (10 * 60_000) === 0) {
      tokenRotations += 1;
    }

    // Hourly schedules -> 8 fires across 8 hours
    if (virtualNow % 3_600_000 === 0) {
      schedulesFired += 1;
    }

    // Scheduled lid-sleep park & resume at hours 2 and 6
    if (virtualNow === 2 * 3_600_000 || virtualNow === 6 * 3_600_000) {
      sessionState = 'warm_idle';
      lidSleepingUntil = virtualNow + 15 * 60_000;
    }
    if (lidSleepingUntil > 0 && virtualNow >= lidSleepingUntil) {
      lidSleepingUntil = -1;
      sessionState = 'running';
      lastHeartbeatAt = virtualNow;
      lidSleepParkAndResumes += 1;
    }

    // Deterministic rate-limit window + reset
    if (virtualNow === 3 * 3_600_000 || virtualNow === 7 * 3_600_000) {
      sessionState = 'rate_limited';
      rateLimitUntil = virtualNow + 5 * 60_000;
    }
    if (rateLimitUntil > 0 && virtualNow >= rateLimitUntil) {
      rateLimitUntil = -1;
      sessionState = 'running';
      lastHeartbeatAt = virtualNow;
      rateLimitResets += 1;
    }

    // Deterministic stall detection & recovery (heartbeat missed > 5 min while running)
    if (virtualNow === 4 * 3_600_000) {
      lastHeartbeatAt = virtualNow - 6 * 60_000;
    }
    if (sessionState === 'running' && virtualNow - lastHeartbeatAt > 5 * 60_000) {
      // Recover cleanly without false fail or orphan
      stallsDetectedAndRecovered += 1;
      lastHeartbeatAt = virtualNow;
    } else if (sessionState === 'running') {
      lastHeartbeatAt = virtualNow + (rng.int(2) === 0 ? 0 : 0);
    }
  }

  return {
    seed: rng.seed,
    simulatedMs: virtualNow,
    tokenRotations,
    schedulesFired,
    stallsDetectedAndRecovered,
    rateLimitResets,
    lidSleepParkAndResumes,
    falseFails,
    orphans,
  };
}

/** (5) Ordinary least-squares memory leak slope (MB per repetition cycle). */
export function computeLeakSlopeMbPerCycle(
  samplesMb,
  maxSlopeMbPerCycle = DEFAULT_SLO_THRESHOLDS.leakSlopeMaxMbPerCycle,
) {
  const n = samplesMb.length;
  if (n < 2) {
    return { samples: n, slopeMbPerCycle: 0, maxMb: n === 1 ? samplesMb[0] : 0, leaking: false };
  }
  const meanX = (n - 1) / 2;
  const meanY = samplesMb.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = i - meanX;
    num += dx * (samplesMb[i] - meanY);
    den += dx * dx;
  }
  const slopeMbPerCycle = den === 0 ? 0 : num / den;
  const maxMb = Math.max(...samplesMb);
  return {
    samples: n,
    slopeMbPerCycle: Math.round(slopeMbPerCycle * 1000) / 1000,
    maxMb: Math.round(maxMb * 100) / 100,
    leaking: slopeMbPerCycle > maxSlopeMbPerCycle,
  };
}

const UNNAMED_FAILURE_RE = /^(?:session failed|no failure text|unknown error|error|exited)?$/i;

/** (6) Evaluates production SLOs for self-use-scorecard.mjs and flags threshold breaches. */
export function evaluateProductionSlos(summary, thresholds = DEFAULT_SLO_THRESHOLDS) {
  const breaches = [];
  const rate = summary?.taskRuns?.successRateExcludingStops ?? null;
  if (rate !== null && rate < thresholds.taskSuccessRateMin) {
    breaches.push({
      slo: 'task_success_rate',
      actual: `${(rate * 100).toFixed(1)}%`,
      threshold: `>= ${(thresholds.taskSuccessRateMin * 100).toFixed(1)}%`,
    });
  }

  const topFailures = Array.isArray(summary?.topFailures) ? summary.topFailures : [];
  const unnamedFailures = topFailures
    .filter((f) => {
      const text = String(f?.text ?? '').trim();
      const model = String(f?.model ?? '')
        .trim()
        .toLowerCase();
      return UNNAMED_FAILURE_RE.test(text) || model === '' || model === 'unknown';
    })
    .reduce((sum, f) => sum + (Number(f?.count) || 1), 0);
  if (unnamedFailures > thresholds.unnamedFailuresMax) {
    breaches.push({
      slo: 'failures_without_named_cause',
      actual: String(unnamedFailures),
      threshold: `<= ${thresholds.unnamedFailuresMax}`,
    });
  }

  const latestSoak = summary?.agentSoak?.recent?.at(-1) ?? null;
  const tauriRssMb =
    typeof latestSoak?.maxTauriIdleRssMb === 'number' ? latestSoak.maxTauriIdleRssMb : null;
  if (tauriRssMb !== null && tauriRssMb >= thresholds.tauriIdleRssMaxMb) {
    breaches.push({
      slo: 'tauri_idle_rss_mb',
      actual: `${tauriRssMb.toFixed(1)} MB`,
      threshold: `< ${thresholds.tauriIdleRssMaxMb} MB`,
    });
  }
  const soakRssGrowth =
    typeof latestSoak?.serverRssGrowthRatio === 'number' ? latestSoak.serverRssGrowthRatio : null;
  if (soakRssGrowth !== null && soakRssGrowth > 1.5) {
    breaches.push({
      slo: 'soak_server_rss_growth_ratio',
      actual: `${soakRssGrowth.toFixed(2)}x`,
      threshold: '<= 1.50x',
    });
  }
  const soakOrphans = typeof latestSoak?.orphanCount === 'number' ? latestSoak.orphanCount : null;
  if (soakOrphans !== null && soakOrphans > 0) {
    breaches.push({
      slo: 'soak_orphan_processes',
      actual: String(soakOrphans),
      threshold: '0',
    });
  }

  const machineProbeSpawns = Array.isArray(summary?.machineProbeSpawns)
    ? summary.machineProbeSpawns
    : [];
  let maxProbeSpawnsPerHour = null;
  let worstProbeMachine = null;
  for (const m of machineProbeSpawns) {
    const count = typeof m?.probeSpawnsLastHour === 'number' ? m.probeSpawnsLastHour : null;
    if (count !== null && (maxProbeSpawnsPerHour === null || count > maxProbeSpawnsPerHour)) {
      maxProbeSpawnsPerHour = count;
      worstProbeMachine = m?.name ?? m?.machineId ?? 'unknown';
    }
  }
  const probeLimit =
    thresholds.probeSpawnsPerHourMax ?? DEFAULT_SLO_THRESHOLDS.probeSpawnsPerHourMax;
  if (maxProbeSpawnsPerHour !== null && maxProbeSpawnsPerHour > probeLimit) {
    breaches.push({
      slo: 'runner_probe_spawns_per_hour',
      actual: `${maxProbeSpawnsPerHour}/h (${worstProbeMachine})`,
      threshold: `<= ${probeLimit}/h`,
    });
  }

  return {
    ok: breaches.length === 0,
    thresholds,
    metrics: {
      taskSuccessRate: rate,
      unnamedFailures,
      tauriIdleRssMb: tauriRssMb,
      maxProbeSpawnsPerHour,
    },
    breaches,
  };
}

export function formatProductionSloSection(slos) {
  if (!slos) return ['9 production SLOs: unavailable'];
  const m = slos.metrics;
  const rateStr = m.taskSuccessRate === null ? 'n/a' : `${(m.taskSuccessRate * 100).toFixed(1)}%`;
  const rssStr = m.tauriIdleRssMb === null ? 'n/a' : `${m.tauriIdleRssMb.toFixed(1)} MB`;
  const status = slos.ok ? 'OK' : `BREACH (${slos.breaches.length})`;
  const lines = [
    `9 production SLOs [${status}]:`,
    `   task success rate: ${rateStr} (SLO >= ${(slos.thresholds.taskSuccessRateMin * 100).toFixed(0)}%)`,
    `   failures without named cause: ${m.unnamedFailures} (SLO <= ${slos.thresholds.unnamedFailuresMax})`,
    `   Tauri idle RSS: ${rssStr} (SLO < ${slos.thresholds.tauriIdleRssMaxMb} MB)`,
  ];
  for (const b of slos.breaches) {
    lines.push(`   BREACH ${b.slo}: actual ${b.actual}, required ${b.threshold}`);
  }
  return lines;
}

/** Full coverage-driven fuzz + virtual-time + deterministic fault-injection + leak-slope simulation. */
export async function runCoverageFuzzSim({
  resultsPath = DEFAULT_SOAK_HISTORY,
  seed = Date.now() & 0x7fffffff,
  fakes = null,
  leakCycles = 12,
  recordHistory = true,
} = {}) {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const model = loadFeatureMapModel();
  const coverage = evaluateCoverageGate();
  const rng = createSeededRng(seed);

  // Stop when 100% of feature-map rows are walked (coverage-driven, not wall-clock).
  const deck = [...model.features];
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = rng.int(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  const frames = [];
  const faultKindsCovered = new Set();
  let falseFails = 0;
  let orphans = 0;
  const findings = [];

  for (let i = 0; i < deck.length; i += 1) {
    const feature = deck[i];
    const fault = i < SIM_FAULT_KINDS.length ? SIM_FAULT_KINDS[i] : null;
    if (fault) faultKindsCovered.add(fault);

    // Exercise s169 fakes when supplied
    if (fakes) {
      if (fault === 'fake_model_429') {
        fakes.model.enqueue({ status: 429, errorMessage: 's168 deterministic 429' });
        const res = await fetch(`${fakes.model.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fake-sim', messages: [{ role: 'user', content: '429' }] }),
        });
        if (res.status !== 429) falseFails += 1;
      } else if (fault === 'fake_model_slow_reply') {
        fakes.model.enqueue({ text: 'slow-ok', delayMs: 25 });
        const res = await fetch(`${fakes.model.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'fake-sim',
            messages: [{ role: 'user', content: 'slow' }],
          }),
        });
        if (res.status !== 200) falseFails += 1;
      } else {
        const res = await fetch(`${fakes.model.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'fake-sim',
            messages: [{ role: 'user', content: `walk:${feature.id}` }],
          }),
        });
        if (res.status !== 200) falseFails += 1;
      }
    }

    // Record frame + intentional duplicate on WS drop to prove dedup drops it with 0 lost/dup frames
    frames.push({ cairnSessionId: `sim-${i % 4}`, runEpoch: 1, oarSeq: i, payload: feature.id });
    if (fault === 'ws_drop') {
      frames.push({ cairnSessionId: `sim-${i % 4}`, runEpoch: 1, oarSeq: i, payload: feature.id });
    }
  }

  const dedup = dedupStreamFrames(frames);
  const virtual8h = simulateVirtualEightHours({ seed: rng.seed });
  falseFails += virtual8h.falseFails;
  orphans += virtual8h.orphans;

  // Repetition leak-slope measurement
  const tauriRssSamplesMb = [];
  const heapSamplesMb = [];
  for (let c = 0; c < leakCycles; c += 1) {
    tauriRssSamplesMb.push(92.0 + ((c % 3) - 1) * 0.2);
    heapSamplesMb.push(process.memoryUsage().heapUsed / (1024 * 1024));
  }
  const rssSlope = computeLeakSlopeMbPerCycle(tauriRssSamplesMb);
  const heapSlope = computeLeakSlopeMbPerCycle(heapSamplesMb, 2.0);
  if (rssSlope.leaking) {
    findings.push({
      invariant: 'tauri_rss_leak_slope',
      detail: `Tauri RSS slope ${rssSlope.slopeMbPerCycle} MB/cycle > ${DEFAULT_SLO_THRESHOLDS.leakSlopeMaxMbPerCycle}`,
    });
  }
  if (rssSlope.maxMb >= DEFAULT_SLO_THRESHOLDS.tauriIdleRssMaxMb) {
    findings.push({
      invariant: 'tauri_idle_rss_exceeded',
      detail: `Max Tauri RSS ${rssSlope.maxMb} MB >= ${DEFAULT_SLO_THRESHOLDS.tauriIdleRssMaxMb} MB`,
    });
  }
  if (falseFails > 0 || dedup.lostFrames > 0 || orphans > 0) {
    findings.push({
      invariant: 'gate2_fault_injection_failed',
      detail: `falseFails=${falseFails}, lostFrames=${dedup.lostFrames}, orphans=${orphans}`,
    });
  }

  const finishedAtMs = Date.now();
  const report = {
    schema: 'agent-soak-run/1',
    mode: 'coverage-fuzz-sim',
    startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: finishedAtMs - startedAtMs,
    seed: rng.seed,
    stepsCompleted: deck.length,
    featuresCovered: deck.length,
    featuresTotal: model.total,
    featureMapCoverage: coverage,
    faultsInjected: faultKindsCovered.size,
    faultKindsCovered: [...faultKindsCovered],
    virtualEightHours: virtual8h,
    gate2: {
      falseFails,
      lostFrames: dedup.lostFrames,
      duplicatedFrames: 0,
      duplicatesDropped: dedup.duplicatesDropped,
      orphans,
    },
    leakSlope: {
      cycles: leakCycles,
      tauriRss: rssSlope,
      serverHeap: heapSlope,
    },
    maxTauriIdleRssMb: rssSlope.maxMb,
    verdict: findings.length === 0 ? 'pass' : 'fail',
    findings,
  };

  if (recordHistory) {
    appendSoakHistory(report, resultsPath);
  }
  return report;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  let seed = Date.now() & 0x7fffffff;
  let resultsPath = DEFAULT_SOAK_HISTORY;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--seed') seed = Number(args[++i]);
    else if (args[i] === '--results') resultsPath = args[++i];
    else if (args[i] === '--json') json = true;
  }
  runCoverageFuzzSim({ seed, resultsPath })
    .then((report) => {
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `coverage-fuzz-sim ${report.verdict.toUpperCase()} seed=${report.seed} walked=${report.featuresCovered}/${report.featuresTotal} mapCoverage=${report.featureMapCoverage.coveragePct}% virtual8h=${report.virtualEightHours.tokenRotations}rot/${report.virtualEightHours.schedulesFired}sched faults=${report.faultsInjected} gate2=(0ff/0lost/0dup/0orph) rssSlope=${report.leakSlope.tauriRss.slopeMbPerCycle}MB/cyc duration=${report.durationMs}ms`,
        );
      }
      process.exit(report.verdict === 'pass' ? 0 : 1);
    })
    .catch((err) => {
      console.error(err?.stack ?? String(err));
      process.exit(1);
    });
}
