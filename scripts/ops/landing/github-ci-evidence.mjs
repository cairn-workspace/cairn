import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactError, redactSecrets } from '../security/secret-redaction.mjs';

function usage() {
  console.error(
    'usage: github-ci-evidence.mjs --repo <owner/repo> --sha <40hex> --required <a,b,c> --state <dir> [--superseded]',
  );
  process.exit(2);
}

const NOT_GREEN_EXIT = 1;
const API_ERROR_EXIT = 3;
const NO_RUN_REASON = 'no merge-queue run of its own';
const QUEUE_BRANCH_PREFIX = 'gh-readonly-queue/main/';
const isQueueRun = (run) =>
  run?.event === 'merge_group' && String(run.head_branch ?? '').startsWith(QUEUE_BRANCH_PREFIX);
const RED_RECHECK_MS = 5 * 60_000;
const rawArgs = process.argv.slice(2);
const superseded = rawArgs.includes('--superseded');
const args = new Map();
for (let i = 0; i < rawArgs.length; i += 2) {
  if (rawArgs[i] === '--superseded') i -= 1;
  else args.set(rawArgs[i], rawArgs[i + 1]);
}
const repo = args.get('--repo');
const sha = args.get('--sha');
const required = (args.get('--required') ?? '').split(',').filter(Boolean);
const state = args.get('--state');
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^[0-9a-f]{40}$/.test(sha ?? '') || !state) usage();
const apiBase = (process.env.CAIRN_GITHUB_API_BASE ?? 'https://api.github.com').replace(/\/$/, '');
const cacheDir = join(state, 'github-evidence');
const cachePath = join(cacheDir, `${sha}.json`);
try {
  const cached = JSON.parse(readFileSync(cachePath, 'utf8'));
  if (cached.green === true) process.exit(0);
  const fresh = Date.now() - Date.parse(cached.at) < RED_RECHECK_MS;
  if ((cached.reason === NO_RUN_REASON || superseded) && fresh) {
    console.error(`main merge-queue CI is not successful on ${sha}: ${cached.reason} (cached)`);
    process.exit(NOT_GREEN_EXIT);
  }
} catch {}

function resolveToken() {
  if (process.env.CAIRN_GITHUB_TOKEN) return process.env.CAIRN_GITHUB_TOKEN;
  try {
    return (
      execFileSync('gh', ['auth', 'token'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}
const token = resolveToken();

function writeVerdict(verdict) {
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  writeFileSync(cachePath, JSON.stringify({ sha, at: new Date().toISOString(), ...verdict }), {
    mode: 0o600,
  });
}

async function fetchJson(path) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'cairn-ci-evidence',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${apiBase}${path}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  }).catch((error) => {
    throw redactError(error);
  });
  if (!response.ok) {
    const limited =
      (response.status === 403 || response.status === 429) &&
      response.headers.get('x-ratelimit-remaining') === '0';
    const who = token ? 'authenticated' : 'anonymous (no CAIRN_GITHUB_TOKEN and no gh login)';
    throw new Error(
      `GitHub API ${response.status} for ${path}${limited ? `; request budget exhausted, ${who} caller` : ''}`,
    );
  }
  return response.json();
}

function fail(message, code = NOT_GREEN_EXIT) {
  console.error(redactSecrets(message));
  process.exit(code);
}

async function resolveQueueRun() {
  const runQuery = new URLSearchParams({
    event: 'merge_group',
    head_sha: sha,
    per_page: '1',
  });
  const runs = await fetchJson(`/repos/${repo}/actions/workflows/ci.yml/runs?${runQuery}`);
  const direct = runs.workflow_runs ?? [];
  const queued = direct.filter(isQueueRun);
  if (queued.length > 0) return queued[0];

  let newest = null;
  for (let page = 1; page <= 3; page++) {
    const fallbackQuery = new URLSearchParams({ per_page: '100', page: String(page) });
    const fallback = await fetchJson(
      `/repos/${repo}/actions/workflows/ci.yml/runs?${fallbackQuery}`,
    );
    const rows = fallback.workflow_runs ?? [];
    for (const row of rows) {
      if (row?.head_sha !== sha || !isQueueRun(row)) continue;
      if (newest === null || (row?.id != null && (newest.id == null || row.id > newest.id))) {
        newest = row;
      }
    }
    if (rows.length < 100) break;
  }
  return newest;
}

try {
  const run = await resolveQueueRun();
  const bound = [run?.head_sha, isQueueRun(run), run?.status, run?.conclusion];
  if (bound.join('\t') !== [sha, true, 'completed', 'success'].join('\t')) {
    const reason = !run ? NO_RUN_REASON : `run ${run.status}/${run.conclusion ?? 'none'}`;
    if (run ? run.status === 'completed' : superseded) writeVerdict({ green: false, reason });
    fail(`main merge-queue CI is not successful on ${sha}: ${reason}`);
  }

  const seen = new Map();
  for (let page = 1; page <= 20; page++) {
    const query = new URLSearchParams({ per_page: '100', page: String(page) });
    const checks = await fetchJson(`/repos/${repo}/commits/${sha}/check-runs?${query}`);
    const rows = checks.check_runs ?? [];
    for (const row of rows) seen.set(row.name, row.conclusion);
    if (rows.length < 100) break;
  }
  for (const name of required) {
    if (seen.get(name) !== 'success') fail(`required check ${name} is not green on ${sha}`);
  }
  writeVerdict({ green: true });
} catch (error) {
  if (error instanceof Error && /^(main merge-queue CI|required check)/.test(error.message))
    throw error;
  fail(error instanceof Error ? error.message : String(error), API_ERROR_EXIT);
}
