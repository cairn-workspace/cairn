import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[index];
}

function durationSeconds(run) {
  if (typeof run.durationSec === 'number' && Number.isFinite(run.durationSec)) {
    return Math.max(0, Math.round(run.durationSec));
  }
  const start = Date.parse(run.createdAt ?? '');
  const end = Date.parse(run.updatedAt ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.round((end - start) / 1000);
}

function summarizeGroup(durations, budgetSeconds) {
  const p50Sec = percentile(durations, 50);
  const p95Sec = percentile(durations, 95);
  const maxSec = durations.length > 0 ? Math.max(...durations) : 0;
  return {
    count: durations.length,
    p50Sec,
    p95Sec,
    maxSec,
    regressed: durations.length > 0 && p50Sec > budgetSeconds,
  };
}

export function summarizeRuns(runs, budgetSeconds = 240) {
  const buckets = { pull_request: [], merge_group: [] };
  for (const run of runs) {
    if (run.conclusion !== 'success') continue;
    if (run.event !== 'pull_request' && run.event !== 'merge_group') continue;
    const sec = durationSeconds(run);
    if (sec === null) continue;
    buckets[run.event].push(sec);
  }
  const pullRequest = summarizeGroup(buckets.pull_request, budgetSeconds);
  const mergeGroup = summarizeGroup(buckets.merge_group, budgetSeconds);
  return {
    budgetSeconds,
    pull_request: pullRequest,
    merge_group: mergeGroup,
    regressed: pullRequest.regressed || mergeGroup.regressed,
  };
}

export function formatAuditReport(summary, budgetSeconds = summary.budgetSeconds ?? 240) {
  const lines = [`CI Perf Audit (budget P50 <= ${budgetSeconds}s)`];
  for (const key of ['pull_request', 'merge_group']) {
    const group = summary[key];
    const status = group.count === 0 ? 'NO_DATA' : group.regressed ? 'REGRESSION' : 'OK';
    lines.push(
      `  ${key}: count=${group.count} P50=${group.p50Sec}s P95=${group.p95Sec}s max=${group.maxSec}s [${status}]`,
    );
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    repo: 'cairn-workspace/cairn',
    workflow: 'ci.yml',
    limit: 30,
    budget: 240,
    input: '',
    json: false,
    failOnRegression: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo') opts.repo = argv[++i] ?? opts.repo;
    else if (arg === '--workflow') opts.workflow = argv[++i] ?? opts.workflow;
    else if (arg === '--limit') opts.limit = Number.parseInt(argv[++i] ?? '30', 10);
    else if (arg === '--budget') opts.budget = Number.parseInt(argv[++i] ?? '240', 10);
    else if (arg === '--input') opts.input = argv[++i] ?? '';
    else if (arg === '--json') opts.json = true;
    else if (arg === '--fail-on-regression') opts.failOnRegression = true;
  }
  return opts;
}

function loadRuns(opts) {
  if (opts.input) {
    return JSON.parse(readFileSync(opts.input, 'utf8'));
  }
  const stdout = execFileSync(
    'gh',
    [
      'run',
      'list',
      '--repo',
      opts.repo,
      '--workflow',
      opts.workflow,
      '--limit',
      String(opts.limit),
      '--json',
      'databaseId,event,status,conclusion,createdAt,updatedAt',
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

function main(argv) {
  const opts = parseArgs(argv);
  const runs = loadRuns(opts);
  const summary = summarizeRuns(runs, opts.budget);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatAuditReport(summary, opts.budget));
  }
  if (opts.failOnRegression && summary.regressed) return 1;
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
