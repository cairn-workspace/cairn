import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const PROBE_HISTORY_SCHEMA = 'main-path-probe-history/1';
export const DEFAULT_PROBE_HISTORY = join(
  homedir(),
  '.local/state/cairn/main-path-probe/history.json',
);
export const HISTORY_CAP = 90;
export const RECENT_LIMIT = 7;

export const PROBE_STEPS = Object.freeze([
  'dispatch',
  'workerDone',
  'shipClick',
  'gate',
  'landed',
  'testPass',
]);

export const ACTIVE_PROBE_RUNNERS = Object.freeze(['tw-dev', 'Ians-Mac-mini']);

export const RUNNER_SHORT_LABELS = Object.freeze({
  'tw-dev': 'tw-dev',
  'Ians-Mac-mini': 'mini',
});

const FORBIDDEN_BRANCHES = new Set(['main', 'master', 'HEAD']);
const PROBE_BRANCH_RE = /^probe\/\d{4}-\d{2}-\d{2}$/;
const MACBOOK_RUNNER_RE = /macbook/i;

export function isSafeProbeBranch(branch) {
  return (
    typeof branch === 'string' &&
    !FORBIDDEN_BRANCHES.has(branch.trim()) &&
    PROBE_BRANCH_RE.test(branch.trim())
  );
}

export function evaluateProbeRun(run) {
  const reasons = [];
  const failedRunners = [];
  const failedSteps = [];
  const runnerResults = {};

  if (!run || typeof run !== 'object') {
    return {
      pass: false,
      branchSafe: false,
      readOnlyVerified: false,
      macbookOk: false,
      runnerResults,
      failedRunners,
      failedSteps,
      reasons: ['invalid_run_payload'],
    };
  }

  const branchSafe = isSafeProbeBranch(run.branch);
  if (!branchSafe) {
    reasons.push(`unsafe_branch:${String(run.branch ?? 'missing')}`);
  }

  const runnersObj = run.runners && typeof run.runners === 'object' ? run.runners : {};
  const enrolledRunnerNames = Object.keys(runnersObj);
  const forbiddenMacbookEnrollment = enrolledRunnerNames.some((name) =>
    MACBOOK_RUNNER_RE.test(name),
  );

  const macbook = run.macbook && typeof run.macbook === 'object' ? run.macbook : null;
  const dispatchedToMacbook = Number(macbook?.dispatchedTasks ?? 0);
  const readOnlyVerified =
    !forbiddenMacbookEnrollment &&
    Boolean(macbook) &&
    macbook.readOnly === true &&
    dispatchedToMacbook === 0;

  if (forbiddenMacbookEnrollment) {
    reasons.push('macbook_enrolled_as_active_runner');
  }
  if (!macbook || macbook.readOnly !== true || dispatchedToMacbook !== 0) {
    reasons.push('macbook_readonly_invariant_violated');
  }

  const macbookOk = readOnlyVerified && macbook.ok === true;
  if (readOnlyVerified && !macbookOk) {
    reasons.push(`macbook_health_failed:${macbook.error || 'unhealthy'}`);
  }

  for (const runnerName of ACTIVE_PROBE_RUNNERS) {
    const entry = runnersObj[runnerName];
    if (!entry || typeof entry !== 'object') {
      runnerResults[runnerName] = {
        pass: false,
        totalDurationMs: 0,
        firstFailedStep: 'dispatch',
        error: 'missing_runner_result',
      };
      failedRunners.push(runnerName);
      failedSteps.push({
        runner: runnerName,
        step: 'dispatch',
        error: 'missing_runner_result',
      });
      reasons.push(`missing_runner:${runnerName}`);
      continue;
    }

    const steps = entry.steps && typeof entry.steps === 'object' ? entry.steps : {};
    let totalDurationMs = 0;
    let firstFailedStep = null;
    let firstError = null;

    for (const stepName of PROBE_STEPS) {
      const stepRecord = steps[stepName];
      const durationMs = Number(stepRecord?.durationMs);
      if (Number.isFinite(durationMs) && durationMs >= 0) {
        totalDurationMs += durationMs;
      }

      const validStepPass =
        Boolean(stepRecord) &&
        stepRecord.pass === true &&
        Number.isFinite(durationMs) &&
        durationMs >= 0 &&
        (stepName !== 'landed' ||
          (typeof entry.landedSha === 'string' && entry.landedSha.trim().length > 0));

      if (!validStepPass && firstFailedStep === null) {
        firstFailedStep = stepName;
        firstError =
          stepRecord?.error ||
          (stepName === 'landed' && !entry.landedSha
            ? 'missing_landed_sha'
            : `step_${stepName}_failed`);
      }
    }

    if (Number.isFinite(entry.totalDurationMs) && entry.totalDurationMs >= totalDurationMs) {
      totalDurationMs = entry.totalDurationMs;
    }

    const runnerPass = firstFailedStep === null;
    runnerResults[runnerName] = {
      pass: runnerPass,
      totalDurationMs,
      firstFailedStep,
      error: firstError,
    };

    if (!runnerPass) {
      failedRunners.push(runnerName);
      failedSteps.push({
        runner: runnerName,
        step: firstFailedStep,
        error: firstError,
      });
      reasons.push(`${runnerName}.${firstFailedStep}:${firstError}`);
    }
  }

  const pass = branchSafe && readOnlyVerified && macbookOk && failedRunners.length === 0;

  return {
    pass,
    branchSafe,
    readOnlyVerified,
    macbookOk,
    runnerResults,
    failedRunners,
    failedSteps,
    reasons,
  };
}

export function readProbeHistory(historyPath = DEFAULT_PROBE_HISTORY) {
  if (!existsSync(historyPath)) {
    return { schema: PROBE_HISTORY_SCHEMA, runs: [] };
  }
  try {
    const raw = readFileSync(historyPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schema !== PROBE_HISTORY_SCHEMA ||
      !Array.isArray(parsed.runs)
    ) {
      return { schema: PROBE_HISTORY_SCHEMA, runs: [] };
    }
    return {
      schema: PROBE_HISTORY_SCHEMA,
      runs: parsed.runs.slice(-HISTORY_CAP),
    };
  } catch {
    return { schema: PROBE_HISTORY_SCHEMA, runs: [] };
  }
}

export function writeProbeHistory(history, historyPath = DEFAULT_PROBE_HISTORY) {
  const runs = Array.isArray(history?.runs) ? history.runs.slice(-HISTORY_CAP) : [];
  const payload = {
    schema: PROBE_HISTORY_SCHEMA,
    updatedAt: new Date().toISOString(),
    runs,
  };
  mkdirSync(dirname(historyPath), { recursive: true });
  const tmpPath = `${historyPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, historyPath);
  return payload;
}

export function appendProbeRun(run, historyPath = DEFAULT_PROBE_HISTORY) {
  const current = readProbeHistory(historyPath);
  return writeProbeHistory(
    {
      schema: PROBE_HISTORY_SCHEMA,
      runs: [...current.runs, run],
    },
    historyPath,
  );
}

function computeMedianMs(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function normalizeRatePct(rateInput) {
  if (rateInput === null || rateInput === undefined) return null;
  if (typeof rateInput === 'object') {
    const candidate =
      rateInput.passRatePct ??
      rateInput.successRatePct ??
      rateInput.taskSuccessPct ??
      rateInput.ratePct ??
      rateInput.rate;
    return normalizeRatePct(candidate);
  }
  const num = Number(rateInput);
  if (!Number.isFinite(num) || num < 0) return null;
  const pct = num <= 1 ? num * 100 : num;
  return Number(pct.toFixed(1));
}

function buildRunToken(_run, evaluation) {
  const parts = ACTIVE_PROBE_RUNNERS.map((runnerName) => {
    const shortName = RUNNER_SHORT_LABELS[runnerName] ?? runnerName;
    const res = evaluation.runnerResults[runnerName];
    if (!res) {
      return `${shortName}:missing!`;
    }
    if (res.pass) {
      const secs = Math.max(0, Math.round(res.totalDurationMs / 1000));
      return `${shortName}:${secs}s`;
    }
    return `${shortName}:${res.firstFailedStep || 'err'}!`;
  });

  if (!evaluation.readOnlyVerified || !evaluation.macbookOk) {
    parts.push('macbook!');
  }
  if (!evaluation.branchSafe) {
    parts.push('branch!');
  }

  return `${evaluation.pass ? 'pass' : 'fail'}[${parts.join(',')}]`;
}

export function summarizeProbeProgress(runs = [], prodTaskSuccessRate = null) {
  const safeRuns = Array.isArray(runs) ? runs : [];
  const recentRuns = safeRuns.slice(-RECENT_LIMIT);
  const evaluations = recentRuns.map((run) => ({
    run,
    evaluation: evaluateProbeRun(run),
  }));

  const totalRecent = evaluations.length;
  const passedRecent = evaluations.filter((item) => item.evaluation.pass).length;
  const passRatePct =
    totalRecent > 0 ? Number(((passedRecent / totalRecent) * 100).toFixed(1)) : null;

  const stepBuckets = Object.fromEntries(PROBE_STEPS.map((step) => [step, []]));

  for (const { run } of evaluations) {
    const runnersObj = run?.runners && typeof run.runners === 'object' ? run.runners : {};
    for (const runnerName of ACTIVE_PROBE_RUNNERS) {
      const steps = runnersObj[runnerName]?.steps;
      if (!steps || typeof steps !== 'object') continue;
      for (const stepName of PROBE_STEPS) {
        const ms = Number(steps[stepName]?.durationMs);
        if (Number.isFinite(ms) && ms >= 0) {
          stepBuckets[stepName].push(ms);
        }
      }
    }
  }

  const stepTimings = {};
  for (const stepName of PROBE_STEPS) {
    const samples = stepBuckets[stepName];
    stepTimings[stepName] = {
      count: samples.length,
      p50Ms: computeMedianMs(samples),
      maxMs: samples.length > 0 ? Math.max(...samples) : null,
    };
  }

  const latestEntry = evaluations.at(-1) ?? null;
  const latestMacbookRaw = latestEntry?.run?.macbook ?? null;
  const macbook = latestMacbookRaw
    ? {
        ok: Boolean(latestEntry.evaluation.macbookOk),
        readOnly: latestMacbookRaw.readOnly === true,
        dispatchedTasks: Number(latestMacbookRaw.dispatchedTasks ?? 0),
        sha:
          typeof latestMacbookRaw.sha === 'string' && latestMacbookRaw.sha.trim()
            ? latestMacbookRaw.sha.trim()
            : 'unknown',
        version:
          typeof latestMacbookRaw.version === 'string' && latestMacbookRaw.version.trim()
            ? latestMacbookRaw.version.trim()
            : null,
        error: latestMacbookRaw.error ?? null,
        checkedAt: latestMacbookRaw.checkedAt ?? latestEntry?.run?.finishedAt ?? null,
      }
    : null;

  return {
    schema: PROBE_HISTORY_SCHEMA,
    windowSize: RECENT_LIMIT,
    totalRunsRecorded: safeRuns.length,
    totalRecent,
    passedRecent,
    passRatePct,
    prodTaskSuccessPct: normalizeRatePct(prodTaskSuccessRate),
    runTokens: evaluations.map(({ run, evaluation }) => buildRunToken(run, evaluation)),
    stepTimings,
    macbook,
  };
}

function formatDurationSeconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'n/a';
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatProbeSection(summaryInput, prodTaskSuccessRate = null) {
  const summary =
    summaryInput &&
    typeof summaryInput === 'object' &&
    !Array.isArray(summaryInput) &&
    'stepTimings' in summaryInput &&
    'runTokens' in summaryInput
      ? summaryInput
      : summarizeProbeProgress(
          Array.isArray(summaryInput) ? summaryInput : (summaryInput?.runs ?? []),
          prodTaskSuccessRate ?? summaryInput?.prodTaskSuccessRate ?? null,
        );

  if (!summary || summary.totalRecent === 0) {
    return '10 main-path probe (last 7 runs, oldest first): no runs recorded';
  }

  const passRateStr = `${summary.passRatePct.toFixed(1)}% (${summary.passedRecent}/${summary.totalRecent})`;
  const prodSuffix =
    summary.prodTaskSuccessPct !== null
      ? `, prod task success ${summary.prodTaskSuccessPct.toFixed(1)}%`
      : '';

  const headerLine = `10 main-path probe (last 7 runs, oldest first): ${summary.runTokens.join(' ')} ; pass rate ${passRateStr}${prodSuffix}`;

  const stepFragments = PROBE_STEPS.map((stepName) => {
    const stats = summary.stepTimings?.[stepName];
    if (!stats || stats.count === 0) {
      return `${stepName} n/a`;
    }
    return `${stepName} ${formatDurationSeconds(stats.p50Ms)}/${formatDurationSeconds(stats.maxMs)}`;
  });
  const timingsLine = `   step timings (p50/max): ${stepFragments.join(', ')}`;

  let macbookLine = '   macbook: no check recorded';
  if (summary.macbook) {
    const statusLabel = summary.macbook.ok ? 'ok' : 'fail';
    const shaLabel = `sha=${summary.macbook.sha || 'unknown'}`;
    const versionPart = summary.macbook.version ? `, version=${summary.macbook.version}` : '';
    const errPart =
      !summary.macbook.ok && summary.macbook.error ? ` (${summary.macbook.error})` : '';
    macbookLine = `   macbook: ${statusLabel}, ${shaLabel}${versionPart}${errPart}`;
  }

  return [headerLine, timingsLine, macbookLine].join('\n');
}

export function loadProbeScorecardSnapshot({
  historyPath = DEFAULT_PROBE_HISTORY,
  prodTaskSuccessRate = null,
} = {}) {
  const history = readProbeHistory(historyPath);
  return summarizeProbeProgress(history.runs, prodTaskSuccessRate);
}
