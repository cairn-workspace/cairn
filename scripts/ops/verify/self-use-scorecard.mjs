#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PLACEMENT_METRICS_PATH,
  formatPlacementSection,
  summarizePlacementMetrics,
} from '../deploy/placement.mjs';
import {
  evaluateProductionSlos,
  formatProductionSloSection,
} from '../quality/coverage-fuzz-sim.mjs';
import { redactString } from './agent-passage.mjs';
import {
  DEFAULT_CODE_EXAM_HISTORY,
  DEFAULT_EVAL_HISTORY,
  evalSection,
  formatEvalSection,
  readEvalHistory,
} from './self-use-eval-section.mjs';
import {
  DEFAULT_CLOSE_AFTER_DAYS,
  DEFAULT_MAX_OPEN_ISSUES,
  DEFAULT_REPO,
  formatFailureIntakeLines,
  syncFailureIssues,
} from './self-use-failure-intake.mjs';
import {
  DEFAULT_PROBE_HISTORY,
  formatProbeSection,
  readProbeHistory,
  summarizeProbeProgress,
} from './self-use-probe-section.mjs';
import {
  DEFAULT_SOAK_HISTORY,
  formatSoakSection,
  readSoakHistory,
  soakSection,
} from './self-use-soak-section.mjs';
import { DEFAULT_LEDGER_PATH } from './unknown-bugs-runner.mjs';
import {
  formatUnknownBugsSection,
  readUnknownBugLedger,
  summarizeUnknownBugsSources,
} from './unknown-bugs-sources.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_TEAM = 'eKKX4acGL6e4fAmOb-42E';
const DAY_MS = 86_400_000;
const CONCURRENCY = 6;
const USAGE =
  'usage: node scripts/ops/verify/self-use-scorecard.mjs [--since <ISO>] [--until <ISO>] [--target prod|local] [--team <id>] [--evals <history file>] [--json] [--sync-issues] [--repo <owner/name>] [--dry-run] [--max-open-issues <n>] [--close-after-days <n>]\n' +
  'Dates without an offset are read in local time; pass e.g. 2026-11-30T00:00+08:00 to pin one.';

function parseCli(argv) {
  const opts = {
    target: 'prod',
    team: DEFAULT_TEAM,
    json: false,
    since: null,
    until: null,
    evals: DEFAULT_EVAL_HISTORY,
    codeExamHistory: DEFAULT_CODE_EXAM_HISTORY,
    codeExamCases: undefined,
    soak: DEFAULT_SOAK_HISTORY,
    probe: DEFAULT_PROBE_HISTORY,
    syncIssues: false,
    repo: DEFAULT_REPO,
    dryRun: false,
    maxOpenIssues: DEFAULT_MAX_OPEN_ISSUES,
    closeAfterDays: DEFAULT_CLOSE_AFTER_DAYS,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--json') opts.json = true;
    else if (flag === '--sync-issues') opts.syncIssues = true;
    else if (flag === '--dry-run') opts.dryRun = true;
    else if (flag === '--max-open-issues' || flag === '--close-after-days') {
      const value = argv[++i];
      const parsed = Number.parseInt(value ?? '', 10);
      if (!Number.isFinite(parsed) || parsed < 1)
        throw new Error(`${flag} needs a positive integer\n${USAGE}`);
      if (flag === '--max-open-issues') opts.maxOpenIssues = parsed;
      else opts.closeAfterDays = parsed;
    } else if (flag === '--code-exam-history') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
      opts.codeExamHistory = value;
    } else if (flag === '--code-exam-cases') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
      opts.codeExamCases = value;
    } else if (
      ['--since', '--until', '--target', '--team', '--evals', '--soak', '--repo'].includes(flag)
    ) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
      opts[flag.slice(2)] = value;
    } else throw new Error(`unknown argument ${flag}\n${USAGE}`);
  }
  const until = opts.until === null ? Date.now() : Date.parse(opts.until);
  const since = opts.since === null ? until - 3 * DAY_MS : Date.parse(opts.since);
  if (Number.isNaN(since) || Number.isNaN(until)) throw new Error(`invalid date\n${USAGE}`);
  return { ...opts, sinceMs: since, untilMs: until };
}

/**
 * Production reads go through `agent-passage.mjs api`, the only reader of the owner token.
 * `get` resolves the response body and rejects on any non-200 status.
 */
function createApi(target) {
  const workDir = mkdtempSync(join(tmpdir(), 'self-use-scorecard-'));
  let fileCounter = 0;
  const get = (path) => {
    const out = join(workDir, `r${fileCounter++}.json`);
    const fd = openSync(out, 'w');
    return new Promise((resolveCall, reject) => {
      const child = spawn(
        process.execPath,
        [
          join(REPO_ROOT, 'scripts/ops/verify/agent-passage.mjs'),
          'api',
          '--target',
          target,
          'GET',
          path,
        ],
        { cwd: REPO_ROOT, stdio: ['ignore', fd, 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        closeSync(fd);
        try {
          const report = JSON.parse(readFileSync(out, 'utf8'));
          rmSync(out, { force: true });
          if (code !== 0 || report.status !== 200) {
            reject(new Error(`GET ${path} failed (exit ${code}, status ${report.status ?? '?'})`));
          } else resolveCall(report.data);
        } catch {
          reject(
            new Error(`GET ${path} failed (exit ${code}): ${redactString(stderr).slice(0, 200)}`),
          );
        }
      });
    });
  };
  return { get, close: () => rmSync(workDir, { recursive: true, force: true }) };
}

async function mapPool(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return results;
}

const failureKey = (text) =>
  redactString(text ?? 'no failure text')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
const failureClass = (text) => failureKey(text).toLowerCase().replace(/\d+/g, '#');

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function countBy(items, keyOf) {
  const counts = new Map();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

async function listRunsInWindow(opts, api) {
  const rows = [];
  let before = null;
  for (;;) {
    const query = `limit=50${before === null ? '' : `&before=${encodeURIComponent(before)}`}`;
    const page = await api.get(`/api/teams/${opts.team}/runs?${query}`);
    for (const row of page.runs)
      if (row.at >= opts.sinceMs && row.at < opts.untilMs) rows.push(row);
    const last = page.runs.at(-1);
    if (page.nextCursor === null || last === undefined || last.at < opts.sinceMs) break;
    before = page.nextCursor;
  }
  return rows;
}

function longestStreaks(taskRuns) {
  const byTask = new Map();
  for (const run of taskRuns) {
    if (run.todoId === null) continue;
    byTask.set(run.todoId, [...(byTask.get(run.todoId) ?? []), run]);
  }
  const result = [];
  for (const [todoId, runs] of byTask) {
    runs.sort((a, b) => a.at - b.at);
    let best = { length: 0, text: '' };
    let current = { length: 0, key: '', text: '' };
    for (const run of runs) {
      if (run.status !== 'failed') {
        current = { length: 0, key: '', text: '' };
        continue;
      }
      const key = failureClass(run.failureText);
      current =
        current.length > 0 && current.key === key
          ? { ...current, length: current.length + 1 }
          : { length: 1, key, text: failureKey(run.failureText) };
      if (current.length > best.length) best = { length: current.length, text: current.text };
    }
    result.push({ todoId, title: runs.at(-1).title, streak: best.length, failure: best.text });
  }
  return result.filter((entry) => entry.streak > 0).sort((a, b) => b.streak - a.streak);
}

const SESSION_PAGE = 1000;
/** Worker statuses that mean the task has not started or cannot run yet. */
const WAITING_WORKER = new Set(['opening', 'rate_limited', 'parked_offline']);

const TEST_SESSION_RULES = [
  {
    reason: 'oar-smoke-poke',
    test: (text) => /(?:^|\b|[^A-Za-z0-9_])OAR\s*测试(?:\s*\d{1,2}-\d{1,2})?/iu.test(text),
  },
  {
    reason: 'slice-prod-verify',
    test: (text) => /\bs\d+[\s-]+prod[\s-]+(?:verify|verification|test)\b/i.test(text),
  },
  {
    reason: 'main-path-probe',
    test: (text) => /\bmain-path-probe\b/i.test(text),
  },
  {
    reason: 'verify-stack',
    test: (text) => /\bverify-stack\b/i.test(text),
  },
];

const EXPLICIT_TEST_PREFIX_RE = /^(?:\[?(?:test|smoke|probe|verify|e2e)\]?[\s\-_:/])/i;
const HELLO_TXT_RE = /\bhello\.txt\b/i;
const HELLO_TXT_POKE_CONTEXT_RE =
  /(?:\b(?:poke|smoke|probe|ping|verify|test|oar)\b|测试|探针|连通|验收|\b(?:create|write|touch|echo|cat|read)\b[^\n]{0,40}\bhello\.txt\b|\bhello\.txt\b[^\n]{0,40}\b(?:create|write|touch|echo|smoke|poke|probe|test|verify)\b|(?:创建|新建|写入|生成|读取)[^\n]{0,24}hello\.txt)/iu;

export function classifyTestSession(run) {
  if (!run || typeof run !== 'object') return { excluded: false };
  const metadata =
    run.metadata && typeof run.metadata === 'object'
      ? run.metadata
      : run.meta && typeof run.meta === 'object'
        ? run.meta
        : null;
  if (
    run.isTest === true ||
    run.synthetic === true ||
    metadata?.isTest === true ||
    metadata?.synthetic === true ||
    metadata?.source === 'verify-stack' ||
    metadata?.source === 'prod-verify'
  ) {
    return { excluded: true, reason: 'explicit-test-metadata' };
  }
  const id = typeof run.id === 'string' ? run.id.trim() : '';
  const title = typeof run.title === 'string' ? run.title.trim() : '';
  const prompt = typeof run.prompt === 'string' ? run.prompt.trim() : '';
  const combined = [id, title, prompt].filter(Boolean).join('\n');
  if (EXPLICIT_TEST_PREFIX_RE.test(id) || EXPLICIT_TEST_PREFIX_RE.test(title)) {
    return { excluded: true, reason: 'test-prefix' };
  }
  for (const rule of TEST_SESSION_RULES) {
    if (rule.test(combined)) return { excluded: true, reason: rule.reason };
  }
  if (HELLO_TXT_RE.test(combined)) {
    if (
      /^hello\.txt$/i.test(title) ||
      (title.length > 0 && title.length <= 36 && HELLO_TXT_RE.test(title)) ||
      HELLO_TXT_POKE_CONTEXT_RE.test(combined)
    ) {
      return { excluded: true, reason: 'hello-txt-poke' };
    }
  }
  return { excluded: false };
}

/**
 * Worker sessions by id. A task run whose id has no worker session is a pre-OAR build row. The
 * list is newest-updated first, so a full page that still reaches into the window would drop runs.
 */
async function workerSessionsById(opts, api) {
  const { sessions } = await api.get(`/api/oar/sessions?kind=worker&limit=${SESSION_PAGE}`);
  const oldest = sessions.at(-1);
  if (
    sessions.length === SESSION_PAGE &&
    oldest !== undefined &&
    oldest.updatedAt >= opts.sinceMs
  ) {
    throw new Error(
      `more than ${SESSION_PAGE} worker sessions changed since ${new Date(opts.sinceMs).toISOString()}; pass a later --since`,
    );
  }
  return new Map(sessions.map((session) => [session.id, session]));
}

/** When the runner wrote the worker's first stream record, i.e. when the worker started. */
async function firstRecordAt(api, sessionId) {
  const { records } = await api.get(
    `/api/oar/sessions/${sessionId}/records?viewKind=worker&afterSeq=0&limit=1`,
  );
  return records[0]?.at ?? null;
}

export async function collect(opts, api) {
  const [rows, sessions] = await Promise.all([
    listRunsInWindow(opts, api),
    workerSessionsById(opts, api),
  ]);
  const taskRows = rows.filter((row) => row.kind === 'task');
  const coordRows = rows.filter((row) => row.kind === 'coordinator');
  const fetchTrace = (row) => api.get(`/api/teams/${opts.team}/runs/${row.id}`);

  const taskRuns = await mapPool(taskRows, async (row) => {
    const session = sessions.get(row.id);
    const [trace, startedAt] = await Promise.all([
      fetchTrace(row),
      session === undefined ? null : firstRecordAt(api, session.id),
    ]);
    return {
      id: row.id,
      at: row.at,
      status: row.status,
      todoId: trace.todoId,
      title: trace.title,
      failureText: trace.failure?.text ?? null,
      models: trace.models,
      worker:
        session === undefined
          ? null
          : {
              status: session.status,
              machineId: session.machineId,
              createdAt: session.createdAt,
              startedAt,
            },
    };
  });
  const coordRuns = await mapPool(coordRows, async (row) => {
    if (row.status !== 'failed') return { ...row, failureText: null, models: [] };
    const trace = await fetchTrace(row);
    return { ...row, failureText: trace.failure?.text ?? null, models: trace.models };
  });
  return { taskRuns, coordRuns };
}

/** Open tasks whose worker has not started or cannot run, and which of them show no reason. */
export async function waitingWithoutReason(opts, api) {
  const { entries } = await api.get(`/api/tasks?teamId=${encodeURIComponent(opts.team)}`);
  const checked = await mapPool(
    entries.filter(
      (entry) => entry.kind === 'todo' && entry.oarSessionId != null && entry.archivedAt == null,
    ),
    async (entry) => {
      const { session } = await api.get(`/api/oar/sessions/${entry.oarSessionId}`);
      if (!WAITING_WORKER.has(session.status)) return null;
      const hasReason =
        entry.waitingOn != null ||
        entry.quotaWait != null ||
        entry.retry != null ||
        (entry.blockedBy?.length ?? 0) > 0;
      return { todoId: entry.id, seqNum: entry.seqNum, hasReason };
    },
  );
  const waiting = checked.filter((entry) => entry !== null);
  return {
    waitingTasks: waiting.length,
    withoutReason: waiting.filter((entry) => !entry.hasReason).map((entry) => `#${entry.seqNum}`),
  };
}

export function summarize(opts, { taskRuns: rawTaskRuns, coordRuns }, waiting) {
  const taskRuns = [];
  const excludedTestSessions = [];
  for (const run of rawTaskRuns) {
    const check = classifyTestSession(run);
    if (check.excluded) {
      excludedTestSessions.push({
        id: run.id,
        title: run.title ?? null,
        status: run.status,
        reason: check.reason,
        at: typeof run.at === 'number' ? new Date(run.at).toISOString() : (run.at ?? null),
      });
    } else {
      taskRuns.push(run);
    }
  }
  const done = taskRuns.filter((run) => run.status === 'done').length;
  const failed = taskRuns.filter((run) => run.status === 'failed').length;
  const stopped = taskRuns.filter((run) => run.status === 'stopped').length;
  const decided = done + failed;
  const waits = taskRuns
    .flatMap((run) => (run.worker === null ? [] : [run.worker]))
    .filter((worker) => worker.createdAt >= opts.sinceMs && worker.createdAt < opts.untilMs)
    .map((worker) => (worker.startedAt === null ? null : worker.startedAt - worker.createdAt))
    .filter((ms) => ms !== null && ms >= 0)
    .sort((a, b) => a - b);
  const coordFailed = coordRuns.filter((run) => run.status === 'failed');
  const wokenByMailOrIm = coordRuns.filter((run) => run.woke).length;
  const failures = [...taskRuns.filter((run) => run.status === 'failed'), ...coordFailed].map(
    (run) => ({ text: failureKey(run.failureText), model: run.models.at(-1) ?? 'unknown' }),
  );
  const topFailures = countBy(failures, (f) => `${f.text}\u0000${f.model}`)
    .slice(0, 5)
    .map(([key, count]) => {
      const [text, model] = key.split('\u0000');
      return { text, model, count };
    });
  return {
    window: {
      since: new Date(opts.sinceMs).toISOString(),
      until: new Date(opts.untilMs).toISOString(),
    },
    target: opts.target,
    taskRuns: {
      total: taskRuns.length,
      done,
      failed,
      stoppedByOwner: stopped,
      other: taskRuns.length - done - failed - stopped,
      successRateExcludingStops: decided === 0 ? null : done / decided,
    },
    retryStreaksOverThree: longestStreaks(taskRuns).filter((entry) => entry.streak > 3),
    workerWaitToStartMs: {
      workers: waits.length,
      p50: percentile(waits, 50),
      p90: percentile(waits, 90),
    },
    waitingNow: waiting,
    coordinator: {
      turns: coordRuns.length,
      failed: coordFailed.length,
      failureRate: coordRuns.length === 0 ? null : coordFailed.length / coordRuns.length,
      failuresByCause: countBy(coordFailed, (run) => failureClass(run.failureText)).map(
        ([cause, count]) => ({ cause: cause.slice(0, 90), count }),
      ),
      wokenByMailOrIm,
      wokenShare: coordRuns.length === 0 ? null : wokenByMailOrIm / coordRuns.length,
    },
    topFailures,
    excludedTestSessions,
  };
}

const pct = (value) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const minutes = (ms) => (ms === null ? 'n/a' : `${(ms / 60_000).toFixed(1)}m`);

export function printHuman(s) {
  const t = s.taskRuns;
  console.log(`window ${s.window.since} .. ${s.window.until} (target ${s.target})`);
  console.log(
    `1 task runs: ${t.total} total, ${t.done} done, ${t.failed} failed, ${t.stoppedByOwner} stopped by owner, ${t.other} other; success excl. stops ${pct(t.successRateExcludingStops)}`,
  );
  if (Array.isArray(s.excludedTestSessions) && s.excludedTestSessions.length > 0) {
    console.log(`   excluded test sessions (${s.excludedTestSessions.length}):`);
    for (const ex of s.excludedTestSessions) {
      const label = ex.title ? ` "${ex.title}"` : '';
      console.log(`     - [${ex.reason}] ${ex.id}${label} (${ex.status})`);
    }
  }
  console.log(
    `2 retry streaks > 3: ${
      s.retryStreaksOverThree.length === 0
        ? 'none'
        : s.retryStreaksOverThree.map((e) => `${e.title} x${e.streak} [${e.failure}]`).join('; ')
    }`,
  );
  console.log(
    `3 worker wait-to-start (${s.workerWaitToStartMs.workers} workers): p50 ${minutes(s.workerWaitToStartMs.p50)}, p90 ${minutes(s.workerWaitToStartMs.p90)}`,
  );
  console.log(
    `4 waiting now: ${s.waitingNow.waitingTasks} tasks whose worker has not started or cannot run, ${s.waitingNow.withoutReason.length} with no visible reason${
      s.waitingNow.withoutReason.length === 0 ? '' : ` (${s.waitingNow.withoutReason.join(', ')})`
    }`,
  );
  const c = s.coordinator;
  console.log(
    `5 coordinator turns: ${c.turns} total, ${c.failed} failed (${pct(c.failureRate)}); woken by a non-user trigger (mail, IM, task events) ${c.wokenByMailOrIm} (${pct(c.wokenShare)}); causes: ${
      c.failuresByCause.map((x) => `${x.count}x ${x.cause}`).join(' | ') || 'none'
    }`,
  );
  console.log('6 top failures:');
  for (const f of s.topFailures) console.log(`   ${f.count}x "${f.text}" model ${f.model}`);
  for (const line of formatEvalSection(s.acceptanceEvals)) console.log(line);
  for (const line of formatSoakSection(s.agentSoak)) console.log(line);
  if (s.productionSlos) {
    for (const line of formatProductionSloSection(s.productionSlos)) console.log(line);
  }
  if (s.mainPathProbe) {
    for (const line of formatProbeSection(s.mainPathProbe).split('\n')) console.log(line);
  }
  if (s.failureIntake) {
    for (const line of formatFailureIntakeLines(s.failureIntake)) console.log(line);
  }
  if (s.unknownBugs) {
    for (const line of formatUnknownBugsSection(s.unknownBugs)) console.log(line);
  }
  if (s.placement) {
    for (const line of formatPlacementSection(s.placement)) console.log(line);
  }
}

export async function collectMachineProbeSpawns(opts, api) {
  const machines = await api.get(`/api/teams/${opts.team}/machines`);
  return (Array.isArray(machines) ? machines : [])
    .filter((m) => typeof m?.capabilities?.probeSpawnsLastHour === 'number')
    .map((m) => ({
      machineId: m.id,
      name: m.name ?? m.id,
      probeSpawnsLastHour: m.capabilities.probeSpawnsLastHour,
    }));
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const api = createApi(opts.target);
  try {
    const data = await collect(opts, api);
    const waiting = await waitingWithoutReason(opts, api);
    const machineProbeSpawns = await collectMachineProbeSpawns(opts, api);
    const coreSummary = summarize(opts, data, waiting);
    const baseSummary = {
      ...coreSummary,
      machineProbeSpawns,
      acceptanceEvals: evalSection(readEvalHistory(opts.evals), undefined, {
        casesPath: opts.codeExamCases,
        harvestHistoryPath: opts.codeExamHistory,
      }),
      agentSoak: soakSection(readSoakHistory(opts.soak)),
      mainPathProbe: summarizeProbeProgress(
        readProbeHistory(opts.probe).runs,
        coreSummary.taskRuns.successRateExcludingStops,
      ),
      unknownBugs: summarizeUnknownBugsSources(readUnknownBugLedger(DEFAULT_LEDGER_PATH)),
      placement: summarizePlacementMetrics(
        process.env.PLACEMENT_METRICS_PATH ?? DEFAULT_PLACEMENT_METRICS_PATH,
        opts.untilMs - DAY_MS,
      ),
    };
    const summary = {
      ...baseSummary,
      productionSlos: evaluateProductionSlos(baseSummary),
    };
    if (opts.syncIssues) {
      const evidenceCommand = `node scripts/ops/verify/self-use-scorecard.mjs --target ${opts.target} --team ${opts.team} --since ${summary.window.since} --until ${summary.window.until} --json`;
      const filteredRawData = {
        ...data,
        taskRuns: data.taskRuns.filter((run) => !classifyTestSession(run).excluded),
      };
      summary.failureIntake = syncFailureIssues({
        summary,
        rawData: filteredRawData,
        nowMs: opts.untilMs,
        repo: opts.repo,
        maxOpenIssues: opts.maxOpenIssues,
        closeAfterDays: opts.closeAfterDays,
        dryRun: opts.dryRun,
        evidenceCommand,
      });
    }
    if (opts.json) console.log(JSON.stringify(summary, null, 2));
    else printHuman(summary);
  } finally {
    api.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  main().catch((err) => {
    console.error(redactString(err?.message ?? String(err)));
    process.exit(1);
  });
}
