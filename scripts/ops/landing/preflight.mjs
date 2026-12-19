#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { acquireSlot } from '../../testing/heavy-slots.mjs';
import { repairMigrations } from '../deploy/migration-repair.mjs';
import { formatOverlap, laneOverlaps } from './lane-overlap.mjs';
import { applyMechanicalFixes, HOST_UNREACHABLE, refreshMain } from './preflight-fast-gate.mjs';
import {
  cancelRun,
  describeRun,
  formatRunStatus,
  PREFLIGHT_CONTROL_HINT,
  recordRunStart,
} from './preflight-run-state.mjs';
import {
  LINEARIZE_REFUSAL,
  linearizeOntoUpstream,
  localLane,
  parsePreflightArgs,
  preflightRef,
  stampUnownedCommits,
} from './push-queue.mjs';
import { pollRunToCompletion } from './run-poll.mjs';

export { parsePreflightArgs };

const REASON_TRAILER = 'Preflight-Reason';
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';

export const MAX_CONCURRENT_PREFLIGHT_RUNS = 3;

export function extractCommitReason(message) {
  const match = /^Preflight-Reason:\s*(.+)$/im.exec(message ?? '');
  return match ? match[1].trim() : null;
}

export function upsertPreflightReason(message, reason) {
  const lines = String(message ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^Preflight-Reason:\s/i.test(line));
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  const lastBlank = lines.lastIndexOf('');
  const tailLines = lastBlank === -1 ? [] : lines.slice(lastBlank + 1);
  const endsWithTrailers =
    tailLines.length > 0 &&
    tailLines.every((line) => /^(?:[A-Za-z][A-Za-z0-9-]*:\s|(?:Closes|Part of)\s+#\d+)/.test(line));
  if (lines.length > 0 && !endsWithTrailers) lines.push('');
  lines.push(`${REASON_TRAILER}: ${reason}`);
  return `${lines.join('\n')}\n`;
}

export function readPreflightHistory(historyPath) {
  try {
    if (!existsSync(historyPath)) return {};
    const parsed = JSON.parse(readFileSync(historyPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writePreflightHistory(historyPath, history) {
  mkdirSync(dirname(historyPath), { recursive: true });
  writeFileSync(historyPath, `${JSON.stringify(history, null, 2)}\n`);
}

export function landedOnMain(sha, { cwd = process.cwd(), mainRef = 'origin/main' } = {}) {
  if (spawnSync('git', ['merge-base', '--is-ancestor', sha, mainRef], { cwd }).status === 0) {
    return true;
  }
  const cherry = spawnSync('git', ['cherry', mainRef, sha], { cwd, encoding: 'utf8' });
  if (cherry.status !== 0) return false;
  const unmatched = cherry.stdout.split('\n').filter((line) => line.startsWith('+ '));
  return cherry.stdout.trim() !== '' && unmatched.length === 0;
}

export function pruneLandedEntries(entries, isLanded) {
  const list = Array.isArray(entries) ? entries : [];
  let lastLanded = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.sha && isLanded(list[i].sha)) lastLanded = i;
  }
  return lastLanded === -1 ? list : list.slice(lastLanded + 1);
}

export function evaluateRoundGuard({ priorEntries, sha, reason, lane, taskBranch }) {
  const prior = Array.isArray(priorEntries) ? priorEntries : [];
  const last = prior.at(-1) ?? null;
  if (last && last.sha === sha) {
    return { ok: true, sameSha: true, round: prior.length };
  }
  const round = prior.length + 1;
  if (round < 3 || reason) {
    return { ok: true, sameSha: false, round };
  }
  return {
    ok: false,
    sameSha: false,
    round,
    error: `[preflight] 停下：这是 ${lane} @ ${taskBranch} 的第 ${round} 轮预检，前 ${round - 1} 轮（本地 fast gate 和 GitHub 都算）都没让它落地。先向派单方汇报卡在哪里；获准再跑时加 --reason "<原因>"`,
  };
}

export function stampPreflightReason({ reason, cwd } = {}) {
  const execOpts = cwd ? { encoding: 'utf8', cwd } : { encoding: 'utf8' };
  const body = execFileSync('git', ['log', '-1', '--format=%B', 'HEAD'], execOpts);
  const nextBody = upsertPreflightReason(body, reason);
  if (nextBody.trimEnd() !== body.trimEnd()) {
    execFileSync('git', ['commit', '--amend', '--only', '--allow-empty', '-q', '-F', '-'], {
      ...execOpts,
      input: nextBody,
    });
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], execOpts).trim();
}

export function preflightRun(runs, sha, ref, { priorRunIds = null } = {}) {
  return (
    runs.find(
      (run) =>
        run.path === CI_WORKFLOW_PATH &&
        run.head_sha === sha &&
        run.head_branch === ref &&
        !priorRunIds?.has(run.id),
    ) ?? null
  );
}

const RERUNNABLE_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled']);

export function decideExistingRun(runs, sha, ref) {
  const mine = runs
    .filter(
      (run) => run.path === CI_WORKFLOW_PATH && run.head_sha === sha && run.head_branch === ref,
    )
    .sort((a, b) => b.id - a.id);
  const latest = mine[0];
  if (!latest) return { action: 'push', run: null };
  if (latest.status !== 'completed' || latest.conclusion === 'success') {
    return { action: 'adopt', run: latest };
  }
  if (RERUNNABLE_CONCLUSIONS.has(latest.conclusion)) return { action: 'rerun', run: latest };
  return { action: 'push', run: null };
}

export function rerunFailedJobsArgs(repo, runId) {
  return ['api', '--method', 'POST', `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`];
}

export function rerunAttemptRun(runs, previous) {
  return (
    runs.find(
      (run) => run.id === previous.id && (run.run_attempt ?? 1) > (previous.run_attempt ?? 1),
    ) ?? null
  );
}

export function reuseRunForUnchangedTip({
  existing,
  sha,
  ref,
  requestRerun,
  readRuns,
  sleep,
  log,
}) {
  const decision = decideExistingRun(existing, sha, ref);
  if (decision.action === 'push') return null;
  const { run } = decision;
  if (decision.action === 'adopt') {
    log(`[preflight] ${sha.slice(0, 9)} already has a ci run (${run.status}); reusing it`);
    return { ok: true, run };
  }
  log(
    `[preflight] ${sha.slice(0, 9)} is already on its preflight branch and run ${run.id} ended ${run.conclusion}; rerunning its failed jobs instead of pushing`,
  );
  if (!requestRerun(run.id)) {
    return { ok: false, error: `[preflight] could not rerun the failed jobs of ${run.html_url}` };
  }
  const appearance = waitForPreflightRun({
    readRun: () => rerunAttemptRun(readRuns(), run),
    sleep,
    log,
  });
  if (!appearance.run) {
    return {
      ok: false,
      error: `[preflight] requested a rerun of ${run.html_url} but no new attempt appeared after ${(appearance.elapsedMs / 1000).toFixed(1)}s`,
    };
  }
  return { ok: true, run: appearance.run };
}

export const PREFLIGHT_RUN_APPEARANCE_TIMEOUT_MS = 5 * 60_000;

export function waitForPreflightRun({
  readRun,
  sleep,
  log = console.log,
  pollSeconds = 5,
  timeoutMs = PREFLIGHT_RUN_APPEARANCE_TIMEOUT_MS,
  now = () => Date.now(),
}) {
  const startedAt = now();
  for (;;) {
    let run = null;
    try {
      run = readRun();
    } catch {}
    const elapsedMs = Math.max(0, now() - startedAt);
    if (run) {
      log(`[preflight] ci run appeared after ${(elapsedMs / 1000).toFixed(1)}s`);
      return { run, elapsedMs };
    }
    if (elapsedMs >= timeoutMs) return { run: null, elapsedMs };
    const sleepMs = Math.min(pollSeconds * 1000, timeoutMs - elapsedMs);
    sleep(sleepMs / 1000);
  }
}

const WORKSPACE_PACKAGE_DIRS = {
  '@cairn/shared': 'packages/shared',
  '@xiechimon/cairn': 'apps/server',
  '@cairn/web': 'apps/web',
  '@xiechimon/cairn-cli': 'apps/daemon',
  '@cairn/integration': 'integration',
};
const ANSI_ESCAPE = new RegExp(`(?:${String.fromCharCode(27)}|\\^\\[)\\[[0-9;]*m`, 'g');
const GH_STEP_PREFIX = /^[^\t]*\t[^\t]*\t(?:\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?)?/;
const TEST_FILE_CANDIDATE = /[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/g;

function normalizeExtractedTestPath(rawPath, pkg, cwd, exists) {
  let rel = String(rawPath ?? '')
    .trim()
    .replace(/^file:\/\//, '')
    .replace(
      /^\/(?:home\/runner\/work\/cairn\/cairn|Users\/[^/]+\/(?:[^/]+\/)*cairn(?:\/\.herdr\/worktrees\/[^/]+\/[^/]+)?)\//,
      '',
    );
  if (pkg && WORKSPACE_PACKAGE_DIRS[pkg]) rel = `${WORKSPACE_PACKAGE_DIRS[pkg]}/${rel}`;
  if (/^e2e\/.+\.spec\.[cm]?[jt]sx?$/.test(rel)) rel = `apps/web/${rel}`;
  rel = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || rel.startsWith('..')) return null;
  const full = resolve(cwd, rel);
  const inside = full === resolve(cwd) || full.startsWith(`${resolve(cwd)}/`);
  return inside && exists(full) ? rel : null;
}

export function extractCiFailedTestFiles(
  logText,
  { cwd = process.cwd(), exists = existsSync } = {},
) {
  const found = new Set();
  const add = (rawPath, pkg = null) => {
    const normalized = normalizeExtractedTestPath(rawPath, pkg, cwd, exists);
    if (normalized) found.add(normalized);
  };
  let inPlaywrightSummary = false;
  let inNodeFailingTests = false;
  for (const rawLine of String(logText ?? '').split('\n')) {
    const line = rawLine.replace(ANSI_ESCAPE, '').replace(GH_STEP_PREFIX, '');
    if (/^\s*\d+\s+failed\s*$/.test(line)) {
      inPlaywrightSummary = true;
      continue;
    }
    if (inPlaywrightSummary) {
      const summaryMatch = /^\s+(?:\[[^\]]+\]\s*›\s*)?(\S+\.spec\.[cm]?[jt]sx?):\d+:\d+/.exec(line);
      if (summaryMatch) {
        add(summaryMatch[1]);
        continue;
      }
      if (line.trim() === '' || !/^\s/.test(line)) inPlaywrightSummary = false;
    }
    if (/^\s*(?:✖\s+)?failing tests:\s*$/.test(line)) {
      inNodeFailingTests = true;
      continue;
    }
    if (inNodeFailingTests) {
      const nodeAtMatch =
        /^\s*test at (?:file:\/\/\S+\/)?(\S+\.test\.[cm]js)(?::\d+(?::\d+)?)?\s*$/.exec(line);
      if (nodeAtMatch) {
        add(nodeAtMatch[1]);
        continue;
      }
      if (/^\s*ℹ\s+tests\b/.test(line) || /^##\[/.test(line)) {
        inNodeFailingTests = false;
      }
    }
    const vitestMatch =
      /^\s*FAIL\s+(?:(@[\w-]+\/[\w-]+)\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s|>|$)/.exec(line);
    if (vitestMatch) add(vitestMatch[2], vitestMatch[1] ?? null);
    const pwMatch =
      /^\s*(?:\d+\)|[✘×]\s+\d+)\s+(?:\[[^\]]+\]\s*›\s*)?(\S+\.spec\.[cm]?[jt]sx?):\d+:\d+/.exec(
        line,
      );
    if (pwMatch) add(pwMatch[1]);
    const nodeLineMatch = /^\s*✖\s+(?:file:\/\/\S+\/)?(\S+\.test\.[cm]js)(?:\s|$)/.exec(line);
    if (nodeLineMatch) add(nodeLineMatch[1]);
    if (line.includes('flake ledger:')) {
      for (const match of line.matchAll(TEST_FILE_CANDIDATE)) add(match[0]);
    }
  }
  return [...found].sort();
}

export function fastGateInvocation({ env = process.env, lastFailedFiles = [] } = {}) {
  const runner = env.CAIRN_PREFLIGHT_GATE_WRAPPER?.trim()
    ? 'CAIRN_PREFLIGHT_GATE_WRAPPER'
    : 'local exact tree';
  const failedArgs = lastFailedFiles.flatMap((file) => ['--last-failed', file]);
  return {
    command: process.execPath,
    args: ['scripts/ops/landing/preflight-fast-gate.mjs', ...failedArgs],
    runner,
  };
}

export function runFastGateBeforePush({
  root,
  spawn = spawnSync,
  env = process.env,
  invocation = fastGateInvocation({ env }),
}) {
  return spawn(invocation.command, invocation.args, { cwd: root, stdio: 'inherit', env });
}

const ACTIVE_PREFLIGHT_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested']);

export function isActivePreflightRun(run) {
  return (
    ACTIVE_PREFLIGHT_STATUSES.has(run?.status) &&
    typeof run?.head_branch === 'string' &&
    run.head_branch.startsWith('preflight/')
  );
}

export function isSupersededRun(run, { ref, sha, currentRun = null }) {
  if (run.head_branch !== ref || run.head_sha === sha) {
    return false;
  }
  if (currentRun) {
    if (
      typeof currentRun.id === 'number' &&
      typeof run.id === 'number' &&
      run.id >= currentRun.id
    ) {
      return false;
    }
    if (
      currentRun.created_at &&
      run.created_at &&
      Date.parse(run.created_at) > Date.parse(currentRun.created_at)
    ) {
      return false;
    }
  }
  return true;
}

export function cancelSupersededRuns({
  repo,
  ref,
  sha,
  currentRun = null,
  gh,
  cancel,
  log = console.log,
}) {
  let runs = [];
  try {
    runs =
      gh([
        'api',
        `repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(ref)}&per_page=30`,
      ])?.workflow_runs ?? [];
  } catch (error) {
    log(`[preflight] could not list superseded runs (${error.message}); leaving them running`);
    return [];
  }
  const anchor =
    currentRun ??
    runs.find(
      (run) => run.path === CI_WORKFLOW_PATH && run.head_branch === ref && run.head_sha === sha,
    ) ??
    null;
  const active = runs.filter(
    (run) =>
      run.path === CI_WORKFLOW_PATH &&
      run.head_branch === ref &&
      run.head_sha !== sha &&
      isActivePreflightRun(run),
  );
  if (active.length === 0) return [];
  const superseded = active.filter((run) => isSupersededRun(run, { ref, sha, currentRun: anchor }));
  return superseded
    .map((run) => run.id)
    .filter((id) => {
      const accepted = cancel(id);
      if (accepted) log(`[preflight] cancelled superseded ci run ${id} on ${ref}`);
      return accepted;
    });
}

export function preflightCapacityDecision({
  activeCount,
  maxRuns = MAX_CONCURRENT_PREFLIGHT_RUNS,
  bypass = false,
}) {
  if (bypass || activeCount < maxRuns) return { action: 'push' };
  return { action: 'wait', activeCount, maxRuns };
}

export const ACTIVE_RUNS_CACHE = '20s';

export function collectActivePreflightRuns({ repo, gh }) {
  let page;
  try {
    page = gh([
      'api',
      '--cache',
      ACTIVE_RUNS_CACHE,
      `repos/${repo}/actions/workflows/ci.yml/runs?per_page=100`,
      '--jq',
      '{workflow_runs: [.workflow_runs[]? | {id, status, head_branch, head_sha, created_at}]}',
    ]);
  } catch (error) {
    return { ok: false, error };
  }
  const unique = new Map();
  for (const run of (page?.workflow_runs ?? []).filter(isActivePreflightRun))
    unique.set(run.id ?? `${run.head_branch}:${run.head_sha}`, run);
  return { ok: true, runs: [...unique.values()] };
}

export const PREFLIGHT_PUSH_POOL = {
  defaultCount: 1,
  dirName: 'preflight-push',
  label: 'preflight-queue',
};

export async function withPreflightAdmission(
  { bypass = false, env = process.env, log = console.log, acquire = acquireSlot } = {},
  fn,
) {
  if (bypass) return await fn();
  const lease = await acquire({
    pool: PREFLIGHT_PUSH_POOL,
    env: { ...env, CAIRN_CPU_SATURATION_PERCENT: '0', CAIRN_HEAVY_GATE_BYPASS: '' },
    log,
  });
  try {
    return await fn();
  } finally {
    lease?.release();
  }
}

export function waitForPreflightCapacity({
  repo,
  gh,
  sleep,
  log = console.log,
  bypass = false,
  replaced = () => false,
  pollSeconds = 20,
  waitMinutes = 60,
  now = () => Date.now(),
}) {
  const deadline = now() + waitMinutes * 60_000;
  for (;;) {
    const active = collectActivePreflightRuns({ repo, gh });
    if (!active.ok) {
      log(
        `[preflight] could not count active preflight runs (${active.error.message}); proceeding after the mandatory fast gate`,
      );
      return { ok: true, degraded: true };
    }
    const activeCount = active.runs.filter((run) => !replaced(run)).length;
    const decision = preflightCapacityDecision({ activeCount, bypass });
    if (decision.action === 'push') return { ok: true, activeCount };
    if (now() > deadline) {
      return {
        ok: false,
        error: `${activeCount} preflight ci runs are still active after ${waitMinutes} minutes; rerun later or set CAIRN_PREFLIGHT_CONCURRENCY_BYPASS=1`,
      };
    }
    log(
      `[preflight] ${activeCount}/${MAX_CONCURRENT_PREFLIGHT_RUNS} preflight ci runs active; waiting ${pollSeconds}s before pushing`,
    );
    sleep(pollSeconds);
  }
}

export function watchVerdict(status, conclusion, watchStatus) {
  if (status === 'completed')
    return { verdict: conclusion === 'success' ? 'green' : 'red', conclusion };
  return watchStatus === 0 ? { verdict: 'unreadable' } : { verdict: 'unreadable', watchStatus };
}

const GH_JSON_MAX_BUFFER = 32 * 1024 * 1024;

export function readGhJson(args, { execFile = execFileSync } = {}) {
  return JSON.parse(
    execFile('gh', args, {
      encoding: 'utf8',
      maxBuffer: GH_JSON_MAX_BUFFER,
    }),
  );
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const control = process.argv.slice(2);
  if (control.length === 1 && (control[0] === '--status' || control[0] === '--cancel')) {
    const controlGitDir = resolve(
      execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], {
        encoding: 'utf8',
      }).trim(),
    );
    if (control[0] === '--status') {
      console.log(formatRunStatus(describeRun(controlGitDir)));
    } else {
      const result = cancelRun(controlGitDir);
      console.log(
        result.cancelled
          ? `[preflight] cancelled this worktree's run (${result.pids.length} processes stopped)`
          : '[preflight] nothing running in this worktree',
      );
    }
    process.exit(0);
  }
  const parsed = parsePreflightArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(1);
  }
  const { wait, stampOnly } = parsed;
  const repo = process.env.CAIRN_REPO ?? 'xiechimon/cairn';
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const root = git(['rev-parse', '--show-toplevel']);
  const gitDir = resolve(root, git(['rev-parse', '--git-dir']));
  const taskBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const lane = localLane(root);
  const ref = `preflight/${lane}`;
  if (!stampOnly) {
    if (!refreshMain({ cwd: root })) {
      console.error(
        '[preflight] could not fetch origin/main, so the gate cannot compare this HEAD with the current main; nothing was judged or pushed. Run preflight again unchanged once GitHub answers.',
      );
      process.exit(HOST_UNREACHABLE);
    }
    if (!linearizeOntoUpstream({ prefix: '[preflight]' }).ok) {
      console.error(`[preflight] ${LINEARIZE_REFUSAL}`);
      process.exit(1);
    }
    const migrations = repairMigrations({ cwd: root });
    if (migrations.conflicts) {
      console.error(
        `[preflight] origin/main already uses this branch's migration number, and rebasing to renumber it stopped at: ${migrations.conflicts.join(', ')}. Rebase onto origin/main, resolve those files, and run preflight again; the migration renumbers itself. Nothing was judged or pushed.`,
      );
      process.exit(1);
    }
    applyMechanicalFixes({ cwd: root });
  }
  if (!stampOnly) {
    recordRunStart(gitDir);
    console.log(PREFLIGHT_CONTROL_HINT);
  }
  const stamped = stampUnownedCommits({ lane, prefix: '[preflight]' });
  if (!stamped.ok) {
    console.error(
      '[preflight] could not stamp the owner trailer (a dirty tree or a conflict); fix that and run it again. Nothing was pushed.',
    );
    process.exit(1);
  }
  const historyPath = join(gitDir, 'cairn-preflight-history.json');
  const historyKey = `${lane}::${taskBranch}`;
  const history = readPreflightHistory(historyPath);
  const priorEntries = pruneLandedEntries(history[historyKey], (candidateSha) =>
    landedOnMain(candidateSha),
  );
  const headReason = extractCommitReason(git(['log', '-1', '--format=%B', 'HEAD']));
  const lastEntry = priorEntries.at(-1) ?? null;
  const effectiveReason =
    parsed.reason ??
    (headReason && (!lastEntry || lastEntry.sha === stamped.sha || lastEntry.reason !== headReason)
      ? headReason
      : null);
  const sha = parsed.reason
    ? stampPreflightReason({ reason: parsed.reason, cwd: root })
    : stamped.sha;
  if (stampOnly) {
    console.log(`[preflight] stamped ${sha}`);
    process.exit(0);
  }
  const ghJson = (args) => readGhJson(args);
  let previousConclusion = lastEntry?.conclusion ?? null;
  let lastFailedRunId = lastEntry?.runId ?? null;
  const cachedFailedFiles = Array.isArray(lastEntry?.failedFiles) ? lastEntry.failedFiles : null;
  if (
    lastEntry &&
    (!previousConclusion || (previousConclusion === 'failure' && cachedFailedFiles === null))
  ) {
    try {
      const runs =
        ghJson([
          'api',
          `repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(ref)}&per_page=20`,
        ])?.workflow_runs ?? [];
      const matched = runs.find(
        (entry) => entry.path === CI_WORKFLOW_PATH && entry.head_sha === lastEntry.sha,
      );
      if (matched?.conclusion) previousConclusion = matched.conclusion;
      if (matched?.id !== undefined) lastFailedRunId = matched.id;
    } catch {}
  }
  const guard = evaluateRoundGuard({
    priorEntries,
    sha,
    reason: effectiveReason,
    lane,
    taskBranch,
  });
  if (!guard.ok) {
    console.error(guard.error);
    process.exit(1);
  }
  const readRunFailedFiles = (runId) => {
    try {
      const failedLog = execFileSync('gh', ['run', 'view', String(runId), '--log-failed'], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return extractCiFailedTestFiles(failedLog, { cwd: root });
    } catch {
      return null;
    }
  };
  let lastFailedFiles = [];
  if (previousConclusion === 'failure') {
    if (cachedFailedFiles !== null) {
      lastFailedFiles = cachedFailedFiles.filter((file) => existsSync(resolve(root, file)));
    } else if (lastFailedRunId !== null && lastFailedRunId !== undefined) {
      const discovered = readRunFailedFiles(lastFailedRunId);
      if (discovered !== null) {
        lastFailedFiles = discovered;
        history[historyKey] = priorEntries.map((entry, idx) =>
          idx === priorEntries.length - 1
            ? {
                ...entry,
                conclusion: 'failure',
                runId: lastFailedRunId,
                failedFiles: discovered,
              }
            : entry,
        );
        writePreflightHistory(historyPath, history);
      }
    }
  }
  if (lastFailedFiles.length > 0) {
    console.log(
      `[preflight] rerunning ${lastFailedFiles.length} previously failed test file(s) from run ${lastFailedRunId ?? lastEntry?.sha?.slice(0, 9)}: ${lastFailedFiles.join(', ')}`,
    );
  }
  try {
    const found = await laneOverlaps({
      repo,
      cwd: root,
      ownRef: ref,
      ownSha: sha,
      ownFiles: git(['diff', '--name-only', 'origin/main...HEAD']).split('\n').filter(Boolean),
    });
    for (const overlap of found) console.warn(formatOverlap(overlap));
  } catch (error) {
    console.warn(
      `[preflight] could not compare this head with other lanes: ${error.message.split('\n')[0]}`,
    );
  }
  const invocation = fastGateInvocation({ lastFailedFiles });
  console.log(
    `[preflight] running the fast gate through ${invocation.runner}; nothing is pushed unless it passes`,
  );
  let gate = runFastGateBeforePush({ root, invocation });
  if (gate.status === HOST_UNREACHABLE) {
    const env = { ...process.env, CAIRN_PREFLIGHT_GATE_WRAPPER: '' };
    console.error(
      '[preflight] the test host did not answer (exit 255); running the same fast gate on this machine instead, one test file at a time, and GitHub CI runs everything it skips',
    );
    gate = runFastGateBeforePush({
      root,
      env,
      invocation: fastGateInvocation({ env, lastFailedFiles }),
    });
  }
  if (gate.status !== 0) {
    if (!guard.sameSha) {
      history[historyKey] = [
        ...priorEntries,
        {
          sha,
          pushedAt: null,
          reason: effectiveReason ?? null,
          conclusion: 'fast-gate-failure',
          runId: null,
          failedFiles: null,
        },
      ];
      writePreflightHistory(historyPath, history);
    }
    console.error('[preflight] fast gate failed on the exact HEAD tree; nothing was pushed.');
    process.exit(gate.status ?? 1);
  }
  const movedHeadError = (outcome = 'Nothing was pushed') => {
    if (git(['rev-parse', 'HEAD']) === sha) return null;
    return `[preflight] HEAD moved from ${sha.slice(0, 9)} while pre-flight was running, so this run does not cover the new HEAD; run it again. ${outcome}.`;
  };
  const refuseMovedHead = (outcome = 'Nothing was pushed') => {
    const error = movedHeadError(outcome);
    if (!error) return;
    console.error(error);
    process.exit(1);
  };
  const succeed = (message) => {
    refuseMovedHead(`${sha.slice(0, 9)} was pushed`);
    console.log(message);
    process.exit(0);
  };
  refuseMovedHead();
  const sleep = (seconds) => spawnSync('sleep', [String(seconds)]);
  const recordedEntries = guard.sameSha
    ? priorEntries
    : [
        ...priorEntries,
        {
          sha,
          pushedAt: new Date().toISOString(),
          reason: effectiveReason ?? null,
          conclusion: null,
          runId: null,
          failedFiles: null,
        },
      ];
  const saveOutcome = (conclusion, runId, failedFiles = []) => {
    const current = readPreflightHistory(historyPath);
    const list = Array.isArray(current[historyKey]) ? current[historyKey] : recordedEntries;
    current[historyKey] = list.map((entry) =>
      entry.sha === sha ? { ...entry, conclusion, runId, failedFiles } : entry,
    );
    writePreflightHistory(historyPath, current);
  };
  const readRun = (priorRunIds = null) => {
    const { workflow_runs: runs } = ghJson([
      'api',
      `repos/${repo}/actions/runs?head_sha=${sha}&per_page=20`,
    ]);
    return preflightRun(runs, sha, ref, { priorRunIds });
  };
  const bypassConcurrency = process.env.CAIRN_PREFLIGHT_CONCURRENCY_BYPASS === '1';
  const admission = await withPreflightAdmission({ bypass: bypassConcurrency }, async () => {
    const preWaitMoved = movedHeadError();
    if (preWaitMoved) return { ok: false, exitCode: 1, error: preWaitMoved };
    const capacity = waitForPreflightCapacity({
      repo,
      gh: ghJson,
      sleep,
      bypass: bypassConcurrency,
      replaced: (run) => isSupersededRun(run, { ref, sha }),
    });
    if (!capacity.ok) {
      return { ok: false, exitCode: 1, error: `[preflight] ${capacity.error}` };
    }
    const prePushMoved = movedHeadError();
    if (prePushMoved) return { ok: false, exitCode: 1, error: prePushMoved };
    let priorRunIds = new Set();
    let existing = [];
    try {
      existing =
        ghJson([
          'api',
          `repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(ref)}&per_page=100`,
        ])?.workflow_runs ?? [];
      priorRunIds = new Set(
        existing
          .filter(
            (entry) =>
              entry.path === CI_WORKFLOW_PATH &&
              entry.head_sha === sha &&
              entry.head_branch === ref &&
              entry.id !== undefined,
          )
          .map((entry) => entry.id),
      );
    } catch {}
    const laneRefListing = spawnSync('git', ['ls-remote', 'origin', preflightRef(lane)], {
      encoding: 'utf8',
    });
    const laneRefGone = laneRefListing.status === 0 && laneRefListing.stdout.trim() === '';
    if (laneRefListing.status === 0 && laneRefListing.stdout.startsWith(sha)) {
      const reused = reuseRunForUnchangedTip({
        existing,
        sha,
        ref,
        log: console.log,
        sleep,
        requestRerun: (runId) =>
          spawnSync('gh', rerunFailedJobsArgs(repo, runId), { stdio: 'inherit' }).status === 0,
        readRuns: () =>
          ghJson([
            'api',
            `repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(ref)}&per_page=100`,
          ])?.workflow_runs ?? [],
      });
      if (reused) {
        if (!reused.ok) return { ok: false, exitCode: 1, error: reused.error };
        history[historyKey] = recordedEntries;
        writePreflightHistory(historyPath, history);
        return reused;
      }
    }
    const push = spawnSync(
      'git',
      [
        'push',
        '--no-follow-tags',
        `--force-with-lease=${preflightRef(lane)}${laneRefGone ? ':' : ''}`,
        'origin',
        `${sha}:${preflightRef(lane)}`,
      ],
      { stdio: 'inherit' },
    );
    if (push.status !== 0) return { ok: false, exitCode: push.status ?? 1, error: null };
    console.log(`[preflight] pushed ${sha.slice(0, 9)} to ${preflightRef(lane)}`);
    history[historyKey] = recordedEntries;
    writePreflightHistory(historyPath, history);
    const appearance = waitForPreflightRun({
      readRun: () => readRun(priorRunIds),
      sleep,
    });
    const { run } = appearance;
    if (!run) {
      return {
        ok: false,
        exitCode: 1,
        error:
          movedHeadError(`${sha.slice(0, 9)} was pushed`) ??
          `[preflight] could not read the run: the ci run did not appear after ${(appearance.elapsedMs / 1000).toFixed(1)}s; check that the ci workflow is enabled`,
      };
    }
    return { ok: true, run };
  });
  if (!admission.ok) {
    if (admission.error) console.error(admission.error);
    process.exit(admission.exitCode);
  }
  const { run } = admission;
  refuseMovedHead(`${sha.slice(0, 9)} was pushed`);
  cancelSupersededRuns({
    repo,
    ref,
    sha,
    currentRun: run,
    gh: ghJson,
    cancel: (id) =>
      spawnSync('gh', ['api', '--method', 'POST', `repos/${repo}/actions/runs/${id}/cancel`], {
        stdio: 'ignore',
      }).status === 0,
  });
  console.log(`[preflight] ci run: ${run.html_url}`);
  if (!wait) {
    succeed(
      '[preflight] rerun with --wait to block until it finishes, then node scripts/ops/landing/push-queue.mjs',
    );
  }
  const currentStatus = () => {
    try {
      const latest = readRun();
      return { status: latest?.status ?? null, conclusion: latest?.conclusion ?? null };
    } catch {
      return null;
    }
  };
  const state = pollRunToCompletion({ readStatus: currentStatus, sleep, log: console.log });
  if (state === null) {
    console.error(
      `[preflight] could not read the run at ${run.html_url}; rerun node scripts/ops/landing/preflight.mjs --wait`,
    );
    process.exit(1);
  }
  const outcome = watchVerdict(state.status, state.conclusion, 0);
  if (outcome.verdict === 'green') {
    saveOutcome('success', run.id, []);
    succeed('[preflight] green — push-queue will accept this head');
  }
  saveOutcome(outcome.conclusion ?? 'failure', run.id, readRunFailedFiles(run.id));
  console.error(
    `[preflight] the run went ${outcome.conclusion}: ${run.html_url}; fix the failing jobs and push again`,
  );
  process.exit(1);
}
