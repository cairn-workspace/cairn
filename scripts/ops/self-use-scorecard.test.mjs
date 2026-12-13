import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EVAL_SCENARIOS, evalSection, formatEvalSection } from './self-use-eval-section.mjs';
import { collect, summarize, waitingWithoutReason } from './self-use-scorecard.mjs';

const TEAM = 'team-1';
const HOUR = 3_600_000;
const UNTIL = Date.parse('2026-12-10T00:30:00Z');
const OPTS = { target: 'prod', team: TEAM, sinceMs: UNTIL - 72 * HOUR, untilMs: UNTIL };
const OAR_AT = UNTIL - 5 * HOUR;
const LEGACY_AT = UNTIL - 30 * HOUR;

const workerSession = (id, status, createdAt) => ({
  id,
  teamId: TEAM,
  kind: 'worker',
  runtime: 'antigravity',
  runtimeSessionId: null,
  machineId: 'machine-1',
  status,
  runEpoch: 1,
  nextGlobalSeq: 1,
  epochCursors: {},
  checkpointEveryRecords: 1000,
  disposeAfterIdleMs: null,
  createdAt,
  updatedAt: createdAt + 60_000,
  closedAt: null,
});

/**
 * Production after OAR: the retired build-steps route answers 404 like every other
 * unknown path, one task run is an OAR worker session and one is a pre-OAR build row.
 */
function oarProdApi() {
  const calls = [];
  const sessions = [
    workerSession('sess-done', 'completed', OAR_AT),
    workerSession('sess-queued', 'opening', UNTIL - HOUR),
    workerSession('sess-quota', 'rate_limited', UNTIL - 2 * HOUR),
  ];
  const routes = new Map([
    [
      `/api/teams/${TEAM}/runs?limit=50`,
      {
        runs: [
          { id: 'sess-done', kind: 'task', at: OAR_AT, status: 'done', woke: false },
          { id: 'build-legacy', kind: 'task', at: LEGACY_AT, status: 'failed', woke: false },
          { id: 'chief-thread-1', kind: 'coordinator', at: OAR_AT, status: 'done', woke: true },
        ],
        nextCursor: null,
      },
    ],
    [
      `/api/teams/${TEAM}/runs/sess-done`,
      { todoId: 'todo-1', title: '#7 Nightly digest', failure: null, models: ['model-a'] },
    ],
    [
      `/api/teams/${TEAM}/runs/build-legacy`,
      {
        todoId: 'todo-2',
        title: '#3 Old build',
        failure: { text: 'runner exited' },
        models: ['model-b'],
      },
    ],
    ['/api/oar/sessions?kind=worker&limit=1000', { sessions }],
    [
      '/api/oar/sessions/sess-done/records?viewKind=worker&afterSeq=0&limit=1',
      { sessionId: 'sess-done', records: [{ at: OAR_AT + 90_000, kind: 'lifecycle' }] },
    ],
    [
      `/api/tasks?teamId=${TEAM}`,
      {
        entries: [
          { kind: 'todo', id: 'todo-q', seqNum: 5, oarSessionId: 'sess-queued', archivedAt: null },
          {
            kind: 'todo',
            id: 'todo-r',
            seqNum: 6,
            oarSessionId: 'sess-quota',
            archivedAt: null,
            waitingOn: { on: 'quota', retryAt: null },
          },
          { kind: 'todo', id: 'todo-1', seqNum: 7, oarSessionId: 'sess-done', archivedAt: null },
          {
            kind: 'todo',
            id: 'todo-2',
            seqNum: 3,
            latestBuildId: 'build-legacy',
            archivedAt: null,
          },
          { kind: 'question', requestId: 'q-1', threadId: 'chief-thread-1', title: 'Pick one' },
        ],
      },
    ],
    ['/api/oar/sessions/sess-queued', { session: sessions[1] }],
    ['/api/oar/sessions/sess-quota', { session: sessions[2] }],
    ['/api/oar/sessions/sess-done', { session: sessions[0] }],
  ]);
  return {
    calls,
    get: async (path) => {
      calls.push(path);
      if (!routes.has(path)) throw new Error(`GET ${path} failed (exit 1, status 404)`);
      return structuredClone(routes.get(path));
    },
  };
}

test('the scorecard reads task runs from OAR worker sessions, never the retired steps route', async () => {
  const api = oarProdApi();
  const data = await collect(OPTS, api);

  const oar = data.taskRuns.find((run) => run.id === 'sess-done');
  assert.deepEqual(oar.worker, {
    status: 'completed',
    machineId: 'machine-1',
    createdAt: OAR_AT,
    startedAt: OAR_AT + 90_000,
  });
  assert.equal(oar.title, '#7 Nightly digest');
  assert.equal(data.taskRuns.find((run) => run.id === 'build-legacy').worker, null);
  assert.equal(
    api.calls.some((path) => path.includes('/steps')),
    false,
  );

  const waiting = await waitingWithoutReason(OPTS, api);
  assert.deepEqual(waiting, { waitingTasks: 2, withoutReason: ['#5'] });

  const summary = summarize(OPTS, data, waiting);
  assert.deepEqual(summary.taskRuns, {
    total: 2,
    done: 1,
    failed: 1,
    stoppedByOwner: 0,
    other: 0,
    successRateExcludingStops: 0.5,
  });
  assert.deepEqual(summary.workerWaitToStartMs, { workers: 1, p50: 90_000, p90: 90_000 });
});

test('the acceptance section lists only scenarios the eval still runs (including external mail MCP)', () => {
  const runWith = (scenario) => ({
    startedAt: '2026-12-06T02:14:22Z',
    mode: 'weekly',
    scenarios: [{ scenario, verdict: 'pass', costUsd: 0.1, repetitions: [{ attempts: [] }] }],
  });
  const lines = formatEvalSection(
    evalSection([runWith('retired-headless-browser'), runWith('mail'), runWith('digest')]),
  );
  assert.equal(
    lines.some((line) => line.trim().startsWith('retired-headless-browser:')),
    false,
  );
  assert.ok(lines.some((line) => line.trim() === 'mail: pass'));
  assert.ok(lines.some((line) => line.trim() === 'digest: pass'));
});

test('every self-use package script names a live eval scenario', () => {
  const scripts = JSON.parse(
    readFileSync(new URL('../../eval/package.json', import.meta.url), 'utf8'),
  ).scripts;
  const exempt = new Set(['weekly', 'signoff', 'smoke', 'admit']);
  for (const [name, command] of Object.entries(scripts)) {
    if (!name.startsWith('eval:self-use-')) continue;
    const scenario = name.slice('eval:self-use-'.length);
    if (exempt.has(scenario)) continue;
    assert.ok(
      EVAL_SCENARIOS.includes(scenario),
      `${name} names deleted or unknown scenario ${scenario}: ${command}`,
    );
  }
});

test('code-task exam reports >= 20 admitted cases and per-case verdicts from daily.json (s179)', () => {
  const section = evalSection([
    {
      startedAt: '2026-12-13T15:00:00Z',
      mode: 'change',
      scenarios: [
        {
          scenario: 'code-task',
          verdict: 'pass',
          caseId: 'daemon-non-git-changes',
          costUsd: 0.01,
          repetitions: [{ attempts: [{ class: 'pass' }] }],
        },
      ],
    },
  ]);
  assert.ok(section.codeTaskExam.totalCases >= 20);
  const found = section.codeTaskExam.cases.find((c) => c.id === 'daemon-non-git-changes');
  assert.equal(found?.verdict, 'pass');
  const lines = formatEvalSection(section);
  assert.ok(
    lines.some(
      (line) => line.includes('code-task exam:') && line.includes('daemon-non-git-changes=pass'),
    ),
  );
});
