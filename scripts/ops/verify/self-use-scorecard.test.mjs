import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateProductionSlos } from '../quality/coverage-fuzz-sim.mjs';
import {
  classifyTestSession,
  collect,
  collectMachineProbeSpawns,
  printHuman,
  summarize,
  waitingWithoutReason,
} from './self-use-scorecard.mjs';

const TEAM = 'team-1';
const HOUR = 3_600_000;
const UNTIL = Date.parse('2026-12-10T00:30:00Z');
const OPTS = { target: 'local', team: TEAM, sinceMs: UNTIL - 72 * HOUR, untilMs: UNTIL };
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

test('classifyTestSession and summarize exclude synthetic prod test traffic and list each reason', () => {
  assert.deepEqual(classifyTestSession({ id: 'r1', title: '#1 OAR 测试 12-11' }), {
    excluded: true,
    reason: 'oar-smoke-poke',
  });
  assert.deepEqual(classifyTestSession({ id: 'r2', title: '#2 Create hello.txt smoke test' }), {
    excluded: true,
    reason: 'hello-txt-poke',
  });
  assert.deepEqual(classifyTestSession({ id: 's121-prod-verify-01', title: '#3 prod check' }), {
    excluded: true,
    reason: 'slice-prod-verify',
  });
  assert.deepEqual(
    classifyTestSession({
      id: '7DDJ-4_4wuTp11U-KOMiX',
      title: 'Reply with OK only (s121 prod verification)',
    }),
    { excluded: true, reason: 'slice-prod-verify' },
  );
  assert.deepEqual(
    classifyTestSession({ id: 'r-real', title: '#14 rebase task onto main and re-ship' }),
    { excluded: false },
  );

  const syntheticRuns = Array.from({ length: 11 }, (_, i) => ({
    id: `poke-${i}`,
    at: OAR_AT,
    status: i < 7 ? 'done' : 'failed',
    todoId: `todo-p-${i}`,
    title: `#${i + 1} OAR 测试 12-11`,
    failureText: i < 7 ? null : 'workspace disk 5104 MB is below floor 5120 MB',
    models: ['opencode-go/iceman-contributor-free'],
    worker: null,
  }));
  const prodVerify = {
    id: 's121-prod-verify',
    at: OAR_AT,
    status: 'failed',
    todoId: 'todo-s121',
    title: '#12 s121-prod-verify',
    failureText: 'workspace prepare failed: git clone failed (exit 128)',
    models: ['opencode-go/iceman-contributor-free'],
    worker: null,
  };
  const realRuns = Array.from({ length: 4 }, (_, i) => ({
    id: `real-${i}`,
    at: OAR_AT,
    status: 'done',
    todoId: `todo-real-${i}`,
    title: `#${20 + i} Fix real Cairn issue`,
    failureText: null,
    models: ['claude-sonnet-5-5'],
    worker: null,
  }));

  const s = summarize(
    OPTS,
    { taskRuns: [...syntheticRuns, prodVerify, ...realRuns], coordRuns: [] },
    { waitingTasks: 0, withoutReason: [] },
  );
  assert.equal(s.excludedTestSessions.length, 12);
  assert.equal(s.taskRuns.total, 4);
  assert.equal(s.taskRuns.done, 4);
  assert.equal(s.taskRuns.failed, 0);
  assert.equal(s.taskRuns.successRateExcludingStops, 1);

  const printed = [];
  const orig = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try {
    printHuman({
      ...s,
      agentSoak: { runsRecorded: 0, last: [], latestMaxRssMb: null },
    });
  } finally {
    console.log = orig;
  }
  const text = printed.join('\n');
  assert.match(text, /excluded test sessions \(12\):/);
  assert.match(text, /\[oar-smoke-poke\] poke-0/);
  assert.match(text, /\[slice-prod-verify\] s121-prod-verify/);
});

test('evaluateProductionSlos flags bare exited failure as failures_without_named_cause', () => {
  const res = evaluateProductionSlos({
    taskRuns: { successRateExcludingStops: 1.0 },
    topFailures: [{ text: 'exited', model: 'anthropic-ultra/claude-sonnet-5-5', count: 1 }],
  });
  assert.equal(
    res.breaches.some((b) => b.slo === 'failures_without_named_cause'),
    true,
  );
});

test('s189: probe spawn stats come from the team machines route, which returns a bare array', async () => {
  const paths = [];
  const api = {
    get: async (path) => {
      paths.push(path);
      return [
        { id: 'm1', name: 'box', capabilities: { probeSpawnsLastHour: 7 } },
        { id: 'm2', capabilities: {} },
      ];
    },
  };
  const out = await collectMachineProbeSpawns({ team: TEAM }, api);
  assert.deepEqual(paths, [`/api/teams/${TEAM}/machines`]);
  assert.deepEqual(out, [{ machineId: 'm1', name: 'box', probeSpawnsLastHour: 7 }]);
});

test('issue-5473: active running tasks do not count as failures in successRateExcludingStops', () => {
  const runs = [
    ...Array.from({ length: 9 }, (_, i) => ({
      id: `done-${i}`,
      at: OAR_AT,
      status: 'done',
      todoId: `t-d-${i}`,
      title: `done ${i}`,
      failureText: null,
      models: ['gemini-4-neon'],
      worker: null,
    })),
    ...Array.from({ length: 2 }, (_, i) => ({
      id: `run-${i}`,
      at: OAR_AT,
      status: 'running',
      todoId: `t-r-${i}`,
      title: `running ${i}`,
      failureText: null,
      models: ['gemini-4-neon'],
      worker: null,
    })),
  ];
  const summary = summarize(
    OPTS,
    { taskRuns: runs, coordRuns: [] },
    { waitingTasks: 0, withoutReason: [] },
  );
  assert.equal(summary.taskRuns.done, 9);
  assert.equal(summary.taskRuns.other, 2);
  assert.equal(summary.taskRuns.successRateExcludingStops, 1);
});
