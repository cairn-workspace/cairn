#!/usr/bin/env node
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import {
  ACTIVE_PROBE_RUNNERS,
  appendProbeRun,
  DEFAULT_PROBE_HISTORY,
  evaluateProbeRun,
  formatProbeSection,
  HISTORY_CAP,
  isSafeProbeBranch,
  PROBE_HISTORY_SCHEMA,
  PROBE_STEPS,
  RECENT_LIMIT,
  readProbeHistory,
  summarizeProbeProgress,
  writeProbeHistory,
} from './self-use-probe-section.mjs';

const execFile = promisify(execFileCb);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');
export const DEFAULT_AGENT_PASSAGE_SCRIPT = join(REPO_ROOT, 'scripts/ops/verify/agent-passage.mjs');

const TEST_MODEL_CHAIN = Object.freeze([
  'opencode-go/iceman-contributor-free',
  'opencode/deepseek-v4.1-flash-free',
  'opencode-go/deepseek-v4.1-flash',
]);

const STEP_FAILURE_CODES = Object.freeze({
  dispatch: 'main_path_probe.dispatch_failed',
  workerDone: 'main_path_probe.worker_done_failed',
  shipClick: 'main_path_probe.ship_click_failed',
  gate: 'main_path_probe.gate_failed',
  landed: 'main_path_probe.landed_failed',
  testPass: 'main_path_probe.test_pass_failed',
});

export {
  ACTIVE_PROBE_RUNNERS,
  appendProbeRun,
  DEFAULT_PROBE_HISTORY,
  evaluateProbeRun,
  formatProbeSection,
  HISTORY_CAP,
  PROBE_HISTORY_SCHEMA,
  PROBE_STEPS,
  RECENT_LIMIT,
  readProbeHistory,
  summarizeProbeProgress,
  writeProbeHistory,
};

export function buildProbeBranchName(dateInput = new Date()) {
  let formattedDate;

  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const parsed = new Date(`${trimmed}T00:00:00.000Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
        throw new Error(`Invalid probe calendar date: ${dateInput}`);
      }
      formattedDate = trimmed;
    } else {
      const parsed = new Date(trimmed);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error(`Invalid probe date string: ${dateInput}`);
      }
      formattedDate = parsed.toISOString().slice(0, 10);
    }
  } else if (dateInput instanceof Date) {
    if (Number.isNaN(dateInput.getTime())) {
      throw new Error('Invalid Date instance passed to buildProbeBranchName');
    }
    formattedDate = dateInput.toISOString().slice(0, 10);
  } else {
    throw new Error(`Unsupported date input type: ${typeof dateInput}`);
  }

  const branch = `probe/${formattedDate}`;
  assertSafeProbeBranch(branch);
  return branch;
}

export function assertSafeProbeBranch(branch) {
  if (!isSafeProbeBranch(branch)) {
    throw new Error(
      `Probe safety violation: refusing to operate on branch "${String(branch)}" (must match probe/<YYYY-MM-DD>, never main)`,
    );
  }
  return branch;
}

export function selectModelChain() {
  return [...TEST_MODEL_CHAIN];
}

function normalizeErrorSlug(errorText) {
  const cleaned = String(errorText || 'unknown')
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/\d+/g, '<n>')
    .replace(/[^a-z<>]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'unknown';
}

export function extractProbeFailureCause(run) {
  const evaluation = evaluateProbeRun(run);
  if (evaluation.pass) {
    return null;
  }

  const occurredAt = run?.finishedAt ?? run?.startedAt ?? new Date().toISOString();
  const branch = run?.branch ?? null;
  const runId = run?.runId ?? null;

  if (!evaluation.branchSafe) {
    const error = `Probe targeted unsafe branch "${String(branch)}" instead of probe/<YYYY-MM-DD>`;
    return {
      schema: 'self-use-failure-cause/1',
      source: 'main-path-probe',
      slice: 's177-main-path-probe-daily',
      labels: ['auto:failure', 'area:main-path-probe'],
      category: 'probe_safety_violation',
      code: 'main_path_probe.unsafe_branch',
      runner: 'coordinator',
      step: 'branchGuard',
      fingerprint: 'main-path-probe:coordinator:branchGuard:unsafe_branch',
      title: '[auto:failure] main-path-probe safety guard rejected non-probe branch',
      summary: error,
      error,
      branch,
      runId,
      occurredAt,
    };
  }

  if (!evaluation.readOnlyVerified) {
    const error =
      'MacBook read-only invariant violated (MacBook enrolled or dispatchedTasks !== 0)';
    return {
      schema: 'self-use-failure-cause/1',
      source: 'main-path-probe',
      slice: 's177-main-path-probe-daily',
      labels: ['auto:failure', 'area:main-path-probe'],
      category: 'probe_safety_violation',
      code: 'main_path_probe.macbook_readonly_violation',
      runner: 'macbook',
      step: 'macbookHealth',
      fingerprint: 'main-path-probe:macbook:macbookHealth:readonly_violation',
      title: '[auto:failure] main-path-probe MacBook read-only invariant violated',
      summary: error,
      error,
      branch,
      runId,
      occurredAt,
    };
  }

  if (evaluation.failedSteps.length > 0) {
    const primary = evaluation.failedSteps[0];
    const code = STEP_FAILURE_CODES[primary.step] ?? 'main_path_probe.step_failed';
    const slug = normalizeErrorSlug(primary.error);
    return {
      schema: 'self-use-failure-cause/1',
      source: 'main-path-probe',
      slice: 's177-main-path-probe-daily',
      labels: ['auto:failure', 'area:main-path-probe'],
      category: 'probe_step_failure',
      code,
      runner: primary.runner,
      step: primary.step,
      fingerprint: `main-path-probe:${primary.runner}:${primary.step}:${slug}`,
      title: `[auto:failure] main-path-probe ${primary.runner} failed at ${primary.step}`,
      summary: `Runner ${primary.runner} failed at step ${primary.step} on ${branch}: ${primary.error}`,
      error: primary.error,
      branch,
      runId,
      occurredAt,
    };
  }

  const macError = run?.macbook?.error || 'MacBook health check returned unhealthy status';
  const macSlug = normalizeErrorSlug(macError);
  return {
    schema: 'self-use-failure-cause/1',
    source: 'main-path-probe',
    slice: 's177-main-path-probe-daily',
    labels: ['auto:failure', 'area:main-path-probe'],
    category: 'macbook_health_failure',
    code: 'main_path_probe.macbook_health_failed',
    runner: 'macbook',
    step: 'macbookHealth',
    fingerprint: `main-path-probe:macbook:macbookHealth:${macSlug}`,
    title: '[auto:failure] main-path-probe MacBook read-only health check failed',
    summary: `MacBook read-only health check failed: ${macError}`,
    error: macError,
    branch,
    runId,
    occurredAt,
  };
}

function isIgnoredReadOnlyHealthCheck(check, machines) {
  const id = String(check?.id ?? '');
  if (id === 'project-local-path') {
    return true;
  }
  if (id.startsWith('runner-current:')) {
    const machineName = id.slice('runner-current:'.length);
    const matched = machines.find((m) => String(m?.name ?? m?.id ?? '') === machineName);
    return matched !== undefined && matched.online === false;
  }
  return false;
}

export function parsePassageHealthOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    return { ok: false, sha: 'unknown', version: null, error: 'empty_health_output' };
  }

  try {
    const parsed = JSON.parse(trimmed);
    const machines = Array.isArray(parsed?.machines) ? parsed.machines : [];
    const checks = Array.isArray(parsed?.checks) ? parsed.checks : null;
    const sha =
      parsed?.effectiveSha ??
      parsed?.serverVersion?.commit ??
      parsed?.macbook?.sha ??
      parsed?.sha ??
      'unknown';
    const version =
      parsed?.serverVersion?.version ?? parsed?.macbook?.version ?? parsed?.version ?? null;

    if (checks !== null) {
      const blockingFailures = checks.filter(
        (c) => c && c.ok === false && !isIgnoredReadOnlyHealthCheck(c, machines),
      );
      const ok = blockingFailures.length === 0;
      const error = ok
        ? null
        : blockingFailures
            .map((c) => `${c.id}${c.detail ? `: ${c.detail}` : ''}`)
            .join('; ')
            .slice(0, 240);
      return {
        ok,
        sha: String(sha || 'unknown').slice(0, 12),
        version: version ? String(version) : null,
        error,
      };
    }

    const macNode =
      parsed?.macbook ??
      parsed?.runners?.macbook ??
      (Array.isArray(parsed?.runners)
        ? parsed.runners.find((r) => /macbook/i.test(String(r?.name ?? r?.id ?? '')))
        : null) ??
      parsed;

    const ok =
      typeof macNode?.ok === 'boolean'
        ? macNode.ok
        : typeof macNode?.healthy === 'boolean'
          ? macNode.healthy
          : macNode?.status === 'ok' || macNode?.status === 'healthy';

    const fallbackSha = macNode?.sha ?? macNode?.gitSha ?? macNode?.commit ?? sha ?? 'unknown';
    const fallbackVersion = macNode?.version ?? version ?? null;
    const error = ok ? null : (macNode?.error ?? parsed?.error ?? 'unhealthy_status');

    return {
      ok: Boolean(ok),
      sha: String(fallbackSha || 'unknown').slice(0, 12),
      version: fallbackVersion ? String(fallbackVersion) : null,
      error,
    };
  } catch {
    const shaMatch = trimmed.match(/\b(?:sha|commit|g)([0-9a-f]{7,40})\b/i);
    const versionMatch = trimmed.match(/\b(0\.\d+\.\d+[^\s,;]*)\b/);
    const explicitFail =
      /\bRESULT\s+FAIL\b|\b(fail|failed|error|unreachable|down|unhealthy)\b/i.test(trimmed);
    const explicitOk =
      /\bRESULT\s+PASS\b|\b(ok|healthy|ready|online)\b/i.test(trimmed) && !explicitFail;

    return {
      ok: explicitOk,
      sha: shaMatch ? shaMatch[1].slice(0, 12) : 'unknown',
      version: versionMatch ? versionMatch[1] : null,
      error: explicitOk ? null : trimmed.slice(0, 200),
    };
  }
}

export async function checkMacbookHealthReadOnly({
  agentPassageScript = DEFAULT_AGENT_PASSAGE_SCRIPT,
  execFileFn = execFile,
  timeoutMs = 20_000,
} = {}) {
  const checkedAt = new Date().toISOString();
  const args = [agentPassageScript, 'health', '--target', 'local', '--json'];

  try {
    const { stdout } = await execFileFn(process.execPath, args, {
      cwd: REPO_ROOT,
      timeout: timeoutMs,
      env: { ...process.env, CAIRN_READONLY_HEALTH: '1' },
    });
    const parsed = parsePassageHealthOutput(stdout);
    return {
      ok: parsed.ok,
      sha: parsed.sha,
      version: parsed.version,
      readOnly: true,
      dispatchedTasks: 0,
      checkedAt,
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } catch (err) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    if (stdout) {
      const parsed = parsePassageHealthOutput(stdout);
      return {
        ok: parsed.ok,
        sha: parsed.sha,
        version: parsed.version,
        readOnly: true,
        dispatchedTasks: 0,
        checkedAt,
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      sha: 'unknown',
      version: null,
      readOnly: true,
      dispatchedTasks: 0,
      checkedAt,
      error: message.slice(0, 240),
    };
  }
}

export async function seedScratchProbeRepo({ repoRoot = REPO_ROOT, branch, runId }) {
  assertSafeProbeBranch(branch);

  const scratchRoot = mkdtempSync(join(tmpdir(), 'cairn-main-path-probe-'));
  const bareOriginDir = join(scratchRoot, 'origin.git');
  const seedWorkDir = join(scratchRoot, 'seed-worktree');

  await execFile('git', ['init', '--bare', bareOriginDir]);
  await execFile('git', ['init', '-b', branch, seedWorkDir]);
  await execFile('git', ['config', 'user.name', 'Cairn Probe'], { cwd: seedWorkDir });
  await execFile('git', ['config', 'user.email', 'probe@cairn.local'], { cwd: seedWorkDir });

  const relSeedDir = '.cairn-probe';
  const slug = runId.slice(0, 8);
  mkdirSync(join(seedWorkDir, relSeedDir), { recursive: true });
  const runnerFiles = {};
  for (const runnerName of ACTIVE_PROBE_RUNNERS) {
    const rSlug = runnerName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const relTargetFile = `${relSeedDir}/probe-math-${slug}-${rSlug}.mjs`;
    const relTestFile = `${relSeedDir}/probe-math-${slug}-${rSlug}.test.mjs`;
    writeFileSync(
      join(seedWorkDir, relTargetFile),
      'export function addProbeValues(a, b) {\n  return a - b;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(seedWorkDir, relTestFile),
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        `import { addProbeValues } from './probe-math-${slug}-${rSlug}.mjs';`,
        '',
        "test('addProbeValues sums two numbers', () => {",
        '  assert.equal(addProbeValues(2, 3), 5);',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    runnerFiles[runnerName] = { relTargetFile, relTestFile };
  }

  await execFile('git', ['add', relSeedDir], { cwd: seedWorkDir });
  await execFile('git', ['commit', '-m', `chore(probe): seed failing test on ${branch}`], {
    cwd: seedWorkDir,
  });
  await execFile('git', ['remote', 'add', 'origin', bareOriginDir], { cwd: seedWorkDir });
  await execFile('git', ['push', '-u', 'origin', branch], { cwd: seedWorkDir });

  const { stdout: seedShaOut } = await execFile('git', ['rev-parse', 'HEAD'], {
    cwd: seedWorkDir,
  });

  return {
    repoRoot,
    scratchRoot,
    bareOriginDir,
    seedWorkDir,
    branch,
    seedSha: seedShaOut.trim(),
    runnerFiles,
    cleanup() {
      rmSync(scratchRoot, { recursive: true, force: true });
    },
  };
}

async function runTimedStep(fn) {
  const t0 = performance.now();
  try {
    const value = await fn();
    return {
      record: { pass: true, durationMs: Math.round(performance.now() - t0) },
      value,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      record: {
        pass: false,
        durationMs: Math.round(performance.now() - t0),
        error: message,
      },
      value: null,
    };
  }
}

async function executeScratchRunnerProbe({ runnerName, scratch, modelChain, journeyRunner }) {
  const steps = {};
  let landedSha = null;

  if (typeof journeyRunner === 'function') {
    return journeyRunner({ runnerName, scratch, modelChain });
  }

  // Self-contained isolated probe execution on scratch clone + probe/<date> branch.
  const runnerWorkDir = join(scratch.scratchRoot, `runner-${runnerName}`);
  const dispatchRes = await runTimedStep(async () => {
    await execFile('git', [
      'clone',
      '--branch',
      scratch.branch,
      scratch.bareOriginDir,
      runnerWorkDir,
    ]);
    await execFile('git', ['config', 'user.name', `Cairn Probe (${runnerName})`], {
      cwd: runnerWorkDir,
    });
    await execFile('git', ['config', 'user.email', 'probe@cairn.local'], { cwd: runnerWorkDir });
    const taskBranch = `cairn/probe-${runnerName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    await execFile('git', ['checkout', '-b', taskBranch], { cwd: runnerWorkDir });
    return { taskBranch, model: modelChain[0] };
  });
  steps.dispatch = dispatchRes.record;

  const { relTargetFile, relTestFile } = scratch.runnerFiles[runnerName];
  const workerRes = await runTimedStep(async () => {
    if (!dispatchRes.record.pass) throw new Error('skipped_after_dispatch_failure');
    writeFileSync(
      join(runnerWorkDir, relTargetFile),
      'export function addProbeValues(a, b) {\n  return a + b;\n}\n',
      'utf8',
    );
    await execFile('git', ['add', relTargetFile], { cwd: runnerWorkDir });
    await execFile('git', ['commit', '-m', `fix(probe): fix addProbeValues on ${runnerName}`], {
      cwd: runnerWorkDir,
    });
  });
  steps.workerDone = workerRes.record;

  const shipClickRes = await runTimedStep(async () => {
    if (!workerRes.record.pass) throw new Error('skipped_after_worker_failure');
    await execFile('git', ['fetch', 'origin', scratch.branch], { cwd: runnerWorkDir });
    await execFile('git', ['rebase', `origin/${scratch.branch}`], { cwd: runnerWorkDir });
  });
  steps.shipClick = shipClickRes.record;

  const gateRes = await runTimedStep(async () => {
    if (!shipClickRes.record.pass) throw new Error('skipped_after_ship_failure');
    await execFile(process.execPath, ['--test', relTestFile], { cwd: runnerWorkDir });
  });
  steps.gate = gateRes.record;

  const landedRes = await runTimedStep(async () => {
    if (!gateRes.record.pass) throw new Error('skipped_after_gate_failure');
    assertSafeProbeBranch(scratch.branch);
    await execFile('git', ['push', 'origin', `HEAD:refs/heads/${scratch.branch}`], {
      cwd: runnerWorkDir,
    });
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: runnerWorkDir });
    landedSha = stdout.trim();
    return landedSha;
  });
  steps.landed = landedRes.record;

  const testPassRes = await runTimedStep(async () => {
    if (!landedRes.record.pass || !landedSha) throw new Error('skipped_after_landed_failure');
    const verifyDir = join(scratch.scratchRoot, `verify-${runnerName}`);
    await execFile('git', ['clone', '--branch', scratch.branch, scratch.bareOriginDir, verifyDir]);
    const { stdout: headSha } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: verifyDir });
    if (headSha.trim() !== landedSha) {
      throw new Error(`landed SHA mismatch: expected ${landedSha}, got ${headSha.trim()}`);
    }
    await execFile(process.execPath, ['--test', relTestFile], { cwd: verifyDir });
  });
  steps.testPass = testPassRes.record;

  const totalDurationMs = PROBE_STEPS.reduce(
    (acc, step) => acc + Number(steps[step]?.durationMs ?? 0),
    0,
  );

  return {
    runner: runnerName,
    modelChain,
    landedSha,
    totalDurationMs,
    steps,
  };
}

export async function runMainPathProbe({
  date = new Date(),
  historyPath = DEFAULT_PROBE_HISTORY,
  dryRun = false,
  checkMacbookFn = checkMacbookHealthReadOnly,
  journeyRunner = null,
} = {}) {
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const branch = buildProbeBranchName(date);
  const modelChain = selectModelChain();
  const macbook = await checkMacbookFn();

  if (dryRun) {
    return {
      dryRun: true,
      runId,
      startedAt,
      branch,
      activeRunners: [...ACTIVE_PROBE_RUNNERS],
      modelChain,
      macbook,
      historyPath,
    };
  }

  const scratch = await seedScratchProbeRepo({ repoRoot: REPO_ROOT, branch, runId });
  const runners = {};
  try {
    for (const runnerName of ACTIVE_PROBE_RUNNERS) {
      runners[runnerName] = await executeScratchRunnerProbe({
        runnerName,
        scratch,
        modelChain,
        journeyRunner,
      });
    }
  } finally {
    scratch.cleanup();
  }

  const finishedAt = new Date().toISOString();
  const run = {
    schema: PROBE_HISTORY_SCHEMA,
    runId,
    startedAt,
    finishedAt,
    branch,
    modelChain,
    runners,
    macbook,
  };

  const evaluation = evaluateProbeRun(run);
  run.pass = evaluation.pass;
  const failureCause = extractProbeFailureCause(run);
  if (failureCause) {
    run.failureCause = failureCause;
  }

  const history = appendProbeRun(run, historyPath);
  const summary = summarizeProbeProgress(history.runs);
  return {
    dryRun: false,
    run,
    evaluation,
    failureCause,
    summary,
    historyPath,
  };
}

export async function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'dry-run': { type: 'boolean', default: false },
      history: { type: 'string' },
      json: { type: 'boolean', default: false },
      date: { type: 'string' },
    },
    strict: true,
  });

  const result = await runMainPathProbe({
    date: values.date ?? new Date(),
    historyPath: values.history ?? DEFAULT_PROBE_HISTORY,
    dryRun: values['dry-run'],
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.dryRun) {
    console.log(
      `[main-path-probe] dry-run branch=${result.branch} runners=${result.activeRunners.join(',')} models=${result.modelChain.join(' -> ')} macbook=${result.macbook.ok ? 'ok' : 'fail'}`,
    );
  } else {
    console.log(formatProbeSection(result.summary));
  }

  if (result.dryRun) {
    return result.macbook.readOnly ? 0 : 1;
  }
  return result.evaluation.pass ? 0 : 1;
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === __filename
) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[main-path-probe] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
