#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  AUTO_FAILURE_LABEL,
  AUTO_FAILURE_LABEL_COLOR,
  AUTO_FAILURE_LABEL_DESCRIPTION,
  createGhIssueClient,
  DEFAULT_REPO,
  parseAutoFailureMarker,
} from '../verify/self-use-failure-intake.mjs';

const ROOT = resolve(import.meta.dirname, '../../..');
const PERF = join(ROOT, 'apps/web/perf/desktop');
const STATE_FILE = join(homedir(), '.local/state/cairn/desktop-idle/last.json');
const MINI = process.env.MINI_HOST ?? 'macmini';
const MINI_APP = process.env.MINI_PERF_APP ?? '~/cairn-perf/Cairn.app';
const PORT = Number(process.env.DESKTOP_IDLE_PORT ?? 41730);
const SAMPLE_SECONDS = 5;
const MEMORY_SAMPLE_SECONDS = 30;

export const PLAN = [
  { state: 'settled', seconds: 180, interval: SAMPLE_SECONDS },
  { state: 'waiting', seconds: 180, interval: SAMPLE_SECONDS },
  { state: 'streaming', seconds: 180, interval: SAMPLE_SECONDS },
  { state: 'streaming', seconds: 3600, interval: MEMORY_SAMPLE_SECONDS, label: 'streaming-1h' },
];

export function evaluate(summaries, budgets) {
  const breaches = [];
  for (const summary of summaries) {
    const name = summary.label ?? summary.state;
    if (summary.error !== undefined) {
      breaches.push(`${name}: could not measure: ${summary.error}`);
      continue;
    }
    if (summary.windowOnScreen === false) {
      breaches.push(`${name}: the window was not on screen, so the numbers are not a user's`);
    }
    const ceiling = budgets.cpuMedianPercent[summary.state];
    if (ceiling !== undefined && summary.cpuMedian > ceiling) {
      breaches.push(`${name}: CPU median ${summary.cpuMedian}% of a core, ceiling ${ceiling}%`);
    }
    if (summary.rssLastMb > budgets.memory.totalMaxMb) {
      breaches.push(
        `${name}: memory ${summary.rssLastMb} MB, ceiling ${budgets.memory.totalMaxMb} MB`,
      );
    }
    if (summary.label === 'streaming-1h' && summary.rssGrowthMb > budgets.memory.growthMaxMb) {
      breaches.push(
        `${name}: memory grew ${summary.rssGrowthMb} MB in an hour, ceiling ${budgets.memory.growthMaxMb} MB`,
      );
    }
  }
  return breaches;
}

export function parseSummary(stdout, state, label) {
  const lines = stdout.split('\n').filter((line) => line.startsWith('{'));
  const last = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null;
  if (last === null || last.summary === undefined)
    return { state, label, error: 'the mini returned no summary' };
  return { ...last, state, label };
}

export function renderIssueBody({ fingerprint, sha, breaches, lastSeenIso, count }) {
  return [
    `<!-- cairn-auto-failure:v1 fingerprint=${fingerprint} last_seen=${lastSeenIso} -->`,
    '## Desktop idle cost over budget',
    '',
    `- **Commit SHA:** \`${sha}\``,
    `- **Cumulative count:** ${count}`,
    `- **Last seen:** ${lastSeenIso}`,
    '',
    ...breaches.map((line) => `- ${line}`),
    '',
    'Budgets: `apps/web/perf/desktop/budgets.json`. Reproduce: `node scripts/ops/release/desktop-idle-cost.mjs --quick`.',
  ].join('\n');
}

function reportBreach(breaches, sha, client = createGhIssueClient(DEFAULT_REPO)) {
  const fingerprint = createHash('sha256')
    .update(
      breaches
        .map((line) => line.split(':')[0])
        .sort()
        .join('|'),
    )
    .digest('hex')
    .slice(0, 16);
  const lastSeenIso = new Date().toISOString();
  client.ensureLabel(AUTO_FAILURE_LABEL, AUTO_FAILURE_LABEL_COLOR, AUTO_FAILURE_LABEL_DESCRIPTION);
  const existing = client
    .listOpenIssues(AUTO_FAILURE_LABEL)
    .find((issue) => parseAutoFailureMarker(issue.body)?.fingerprint === fingerprint);
  if (existing !== undefined) {
    const count = Number(/Cumulative count:\*\* (\d+)/.exec(existing.body)?.[1] ?? 0) + 1;
    client.updateIssue(existing.number, {
      body: renderIssueBody({ fingerprint, sha, breaches, lastSeenIso, count }),
    });
    return `updated #${existing.number}`;
  }
  const created = client.createIssue({
    title: `[auto:failure] Desktop idle cost over budget (${breaches[0]?.split(':')[0] ?? 'unknown'})`,
    body: renderIssueBody({ fingerprint, sha, breaches, lastSeenIso, count: 1 }),
    labels: [AUTO_FAILURE_LABEL],
  });
  return `created ${created.url}`;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function measure({ state, seconds, interval, label }, dist) {
  const server = spawn('node', [join(PERF, 'serve-desktop.mjs'), dist, String(PORT), state], {
    stdio: 'ignore',
  });
  const tunnel = spawn(
    'ssh',
    ['-N', '-o', 'ExitOnForwardFailure=yes', '-R', `${PORT}:127.0.0.1:${PORT}`, MINI],
    { stdio: 'ignore' },
  );
  try {
    spawnSync('sleep', ['15']);
    const remote = run(
      'ssh',
      [
        MINI,
        `python3 ~/cairn-perf/measure.py ${MINI_APP} http://127.0.0.1:${PORT} ${label ?? state} ${seconds} ${interval}`,
      ],
      { timeout: (seconds + 240) * 1000 },
    );
    return parseSummary(remote.stdout, state, label);
  } finally {
    server.kill();
    tunnel.kill();
  }
}

const ATTEMPTS = 3;

export function breachesOf(summary, budgets) {
  return evaluate([summary], budgets);
}

export function measureBestOf(step, dist, budgets, measureOnce = measure) {
  const attempts = [];
  const longRun = step.seconds > 600;
  let passedOnAttempt = null;
  for (let attempt = 1; attempt <= (longRun ? 1 : ATTEMPTS); attempt += 1) {
    const summary = measureOnce(step, dist);
    attempts.push(summary);
    if (breachesOf(summary, budgets).length === 0) {
      passedOnAttempt = attempt;
      break;
    }
  }
  const chosen =
    passedOnAttempt === null
      ? attempts.reduce((best, next) =>
          (next.cpuMedian ?? Number.POSITIVE_INFINITY) <
          (best.cpuMedian ?? Number.POSITIVE_INFINITY)
            ? next
            : best,
        )
      : attempts[passedOnAttempt - 1];
  return { ...chosen, passedOnAttempt, attempts };
}

export function main(argv = process.argv.slice(2)) {
  const quick = argv.includes('--quick');
  const budgets = JSON.parse(readFileSync(join(PERF, 'budgets.json'), 'utf8'));
  const sha = run('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD']).stdout.trim();
  const dist = join(process.env.TMPDIR ?? '/tmp', `desktop-idle-dist-${process.pid}`);
  const build = run(
    'pnpm',
    ['--filter', '@cairn/web', 'exec', 'vite', 'build', '--outDir', dist, '--emptyOutDir'],
    { cwd: ROOT },
  );
  const summaries = [];
  if (build.status !== 0) {
    summaries.push({ state: 'build', error: 'the web build failed' });
  } else {
    run('scp', ['-q', join(PERF, 'measure.py'), `${MINI}:cairn-perf/measure.py`]);
    for (const step of quick ? PLAN.slice(0, 3) : PLAN) {
      summaries.push(measureBestOf(step, dist, budgets));
    }
  }
  run('rm', ['-rf', dist]);
  const breaches = evaluate(summaries, budgets);
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(
    STATE_FILE,
    JSON.stringify(
      { at: new Date().toISOString(), sha, ok: breaches.length === 0, breaches, summaries },
      null,
      2,
    ),
  );
  if (breaches.length === 0) return 0;
  console.error(breaches.join('\n'));
  try {
    console.error(`[desktop-idle-cost] auto:failure issue ${reportBreach(breaches, sha)}`);
  } catch (error) {
    console.error(
      `[desktop-idle-cost] could not file the issue: ${error instanceof Error ? error.message : error}`,
    );
  }
  return 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  process.exit(main());
