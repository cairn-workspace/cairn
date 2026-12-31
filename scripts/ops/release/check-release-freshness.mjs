#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { firstUnpublishedBundleCommitMs } from './desktop-release-lag.mjs';
import { extractReleasePublishedSha, fetchNshRelease } from './nsh-preview-decide.mjs';

const HOUR_MS = 60 * 60 * 1000;
const ALERT_ISSUE_TITLE = '[P0] Release freshness alert: nsh desktop channel stale';

export const CHANNEL_FRESHNESS_CONFIG = {
  canary: {
    workflow: 'nsh-canary.yml',
    softLimitMs: 4 * HOUR_MS,
    hardLimitMs: 6 * HOUR_MS,
    dispatchInputs: { publish_release: 'true', force: 'false' },
  },
  stable: {
    workflow: 'nsh-build.yml',
    softLimitMs: 28 * HOUR_MS,
    hardLimitMs: 36 * HOUR_MS,
    dispatchInputs: { channel: 'stable', publish_release: 'true', force: 'false' },
  },
};

export function evaluateChannelFreshness({
  channel,
  publishedSha,
  firstUnpublishedCommitMs,
  activeRunCount = 0,
  nowMs = Date.now(),
  softLimitMs,
  hardLimitMs,
}) {
  if (!publishedSha) {
    return {
      channel,
      status: activeRunCount > 0 ? 'active_run' : 'hard_stale',
      lagHours: null,
      detail: `${channel}: no published SHA found on release tag`,
    };
  }
  if (firstUnpublishedCommitMs === null) {
    return {
      channel,
      status: 'ok',
      lagHours: 0,
      detail: `${channel}: published ${publishedSha.slice(0, 9)} includes all bundle commits on main`,
    };
  }
  const lagMs = Math.max(0, nowMs - firstUnpublishedCommitMs);
  const lagHours = Math.floor(lagMs / HOUR_MS);
  if (lagMs < softLimitMs) {
    return {
      channel,
      status: 'ok',
      lagHours,
      detail: `${channel}: published ${publishedSha.slice(0, 9)} lags by ${lagHours}h (< ${softLimitMs / HOUR_MS}h soft SLA)`,
    };
  }
  if (lagMs >= hardLimitMs) {
    return {
      channel,
      status: 'hard_stale',
      lagHours,
      detail: `${channel}: published ${publishedSha.slice(0, 9)} lags by ${lagHours}h (>= ${hardLimitMs / HOUR_MS}h hard SLA; activeRuns=${activeRunCount})`,
    };
  }
  if (activeRunCount > 0) {
    return {
      channel,
      status: 'active_run',
      lagHours,
      detail: `${channel}: published ${publishedSha.slice(0, 9)} lags by ${lagHours}h with ${activeRunCount} active workflow run(s)`,
    };
  }
  return {
    channel,
    status: 'needs_heal',
    lagHours,
    detail: `${channel}: published ${publishedSha.slice(0, 9)} lags by ${lagHours}h (>= ${softLimitMs / HOUR_MS}h soft SLA, no active run)`,
  };
}

function defaultGit(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8' }).trim();
}

function parseArgs(argv) {
  let repo = process.env.GATE_REPO || 'cairn-workspace/cairn';
  let autoHeal = false;
  let alertIssue = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) {
      repo = argv[i + 1];
      i += 1;
    } else if (arg === '--auto-heal') {
      autoHeal = true;
    } else if (arg === '--alert-issue') {
      alertIssue = true;
    }
  }
  return { repo, autoHeal, alertIssue };
}

function countActiveRuns(repo, workflow, gh) {
  try {
    const raw = gh([
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      workflow,
      '--limit',
      '10',
      '--json',
      'status',
    ]);
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return 0;
    return list.filter((item) => item?.status && item.status !== 'completed').length;
  } catch {
    return 0;
  }
}

function dispatchWorkflow(repo, workflow, inputs, gh) {
  const args = ['workflow', 'run', workflow, '--repo', repo];
  for (const [k, v] of Object.entries(inputs)) {
    args.push('-f', `${k}=${v}`);
  }
  gh(args);
}

function upsertAlertIssue(repo, body, gh) {
  const existingRaw = gh([
    'issue',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--search',
    `in:title "${ALERT_ISSUE_TITLE}"`,
    '--json',
    'number,title',
  ]);
  const existing = JSON.parse(existingRaw);
  const match = Array.isArray(existing)
    ? existing.find((item) => item?.title === ALERT_ISSUE_TITLE)
    : undefined;
  if (match?.number) {
    gh(['issue', 'comment', String(match.number), '--repo', repo, '--body', body]);
    return match.number;
  }
  const created = gh([
    'issue',
    'create',
    '--repo',
    repo,
    '--title',
    ALERT_ISSUE_TITLE,
    '--label',
    'regression',
    '--body',
    body,
  ]);
  return created;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const git = defaultGit;
  const gh = defaultGh;
  const nowMs = Date.now();
  const results = [];
  const healErrors = [];

  for (const [channel, cfg] of Object.entries(CHANNEL_FRESHNESS_CONFIG)) {
    const release = fetchNshRelease({ repo: opts.repo, channel, gh });
    const publishedSha = extractReleasePublishedSha(release);
    let firstUnpublishedCommitMs = null;
    if (publishedSha !== null) {
      try {
        firstUnpublishedCommitMs = firstUnpublishedBundleCommitMs({ publishedSha, git });
      } catch {
        firstUnpublishedCommitMs = 0;
      }
    }
    const activeRunCount = countActiveRuns(opts.repo, cfg.workflow, gh);
    const result = evaluateChannelFreshness({
      channel,
      publishedSha,
      firstUnpublishedCommitMs,
      activeRunCount,
      nowMs,
      softLimitMs: cfg.softLimitMs,
      hardLimitMs: cfg.hardLimitMs,
    });
    results.push(result);
    console.log(`[release-freshness] ${result.status} ${result.detail}`);

    if (
      opts.autoHeal &&
      activeRunCount === 0 &&
      (result.status === 'needs_heal' || result.status === 'hard_stale')
    ) {
      try {
        dispatchWorkflow(opts.repo, cfg.workflow, cfg.dispatchInputs, gh);
        console.log(`[release-freshness] auto-dispatched ${cfg.workflow} for ${channel}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        healErrors.push(`${channel}: failed to dispatch ${cfg.workflow}: ${msg}`);
        console.error(`[release-freshness] ERROR ${channel}: ${msg}`);
      }
    }
  }

  const hardStale = results.filter((r) => r.status === 'hard_stale');
  if (opts.alertIssue && (hardStale.length > 0 || healErrors.length > 0)) {
    const lines = [
      'Automated GitHub Actions release freshness watchdog detected stale desktop release channel(s).',
      '',
      ...results.map((r) => `- \`${r.channel}\` (\`${r.status}\`): ${r.detail}`),
      ...(healErrors.length > 0
        ? ['', 'Auto-heal errors:', ...healErrors.map((e) => `- ${e}`)]
        : []),
      '',
      `Checked at: ${new Date(nowMs).toISOString()}`,
    ];
    upsertAlertIssue(opts.repo, lines.join('\n'), gh);
    process.exitCode = 1;
  } else if (hardStale.length > 0 || healErrors.length > 0) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)
) {
  main();
}
