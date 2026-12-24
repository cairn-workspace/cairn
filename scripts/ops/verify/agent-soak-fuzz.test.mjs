import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { evaluateProductionSlos } from '../quality/coverage-fuzz-sim.mjs';
import {
  checkSoakInvariants,
  createSeededRng,
  FAULT_KINDS,
  generateFuzzPayload,
  loadFeatureMapModel,
  runSoakSession,
} from './agent-soak-fuzz.mjs';
import { startTcpFaultProxy } from './agent-soak-verify-stack.mjs';
import { formatSoakSection, readSoakHistory, soakSection } from './self-use-soak-section.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test('loadFeatureMapModel loads all generated s167 feature-map entries', () => {
  const model = loadFeatureMapModel();
  assert.ok(model.features.length >= 41, `expected >=41 features, got ${model.features.length}`);
  assert.ok(
    model.features.every((f) => typeof f.id === 'string' && Array.isArray(f.apiRoutes)),
    'every feature has id and apiRoutes',
  );
});

test('createSeededRng and generateFuzzPayload are deterministic and cover edge inputs', () => {
  const a = createSeededRng(42);
  const b = createSeededRng(42);
  const seqA = Array.from({ length: 10 }, () => a.next());
  const seqB = Array.from({ length: 10 }, () => b.next());
  assert.deepEqual(seqA, seqB);

  const payloads = Array.from({ length: 24 }, (_, i) =>
    generateFuzzPayload(createSeededRng(100 + i)),
  );
  const kinds = new Set(payloads.map((p) => p.kind));
  assert.ok(kinds.has('unicode_cjk_emoji'));
  assert.ok(kinds.has('long_text'));
  assert.ok(kinds.has('attachment_burst'));
  assert.ok(kinds.has('rapid_concurrent'));
});

test('checkSoakInvariants flags every failure class with minimal repro', () => {
  const findings = checkSoakInvariants({
    unhandledErrors: [{ step: 4, source: 'console', message: 'TypeError: boom' }],
    stuckTasks: [{ step: 7, taskId: 'todo-9', waitMs: 180_000, reason: null }],
    messageAnomalies: [{ step: 8, kind: 'duplicate', clientMessageId: 'msg-1' }],
    serverHeapSamplesMb: [100, 120, 145, 190],
    featureFailures: [{ step: 11, featureId: 'tasks', detail: 'HTTP 500' }],
    seed: 777,
  });
  const types = new Set(findings.map((f) => f.invariant));
  for (const expected of [
    'unhandled_error',
    'stuck_task_no_reason',
    'lost_or_duplicated_message',
    'memory_growth_unbounded',
    'feature_map_check_failed',
  ]) {
    assert.ok(types.has(expected), `missing invariant finding: ${expected}`);
  }
  assert.ok(
    findings.every(
      (f) => typeof f.reproCommand === 'string' && f.reproCommand.includes('--seed 777'),
    ),
  );
});

test('runSoakSession walks s167 feature map with scheduled fault injection and writes scorecard history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's168-soak-test-'));
  const historyPath = join(dir, 'history.json');
  try {
    const injected = [];
    const exercisedFeatures = new Set();
    const result = await runSoakSession({
      resultsPath: historyPath,
      seed: 20261213,
      maxSteps: 60,
      durationMs: 10_000,
      faultEverySteps: 10,
      runners: ['tw-dev-linux', 'macmini', 'temp-home-client'],
      executeStep: async ({ feature, fuzz, fault }) => {
        exercisedFeatures.add(feature.id);
        if (fault) injected.push(fault);
        return {
          ok: true,
          unhandledError: null,
          stuckTask: null,
          messageAnomaly: null,
          serverHeapMb: 112.0,
          fuzzKind: fuzz.kind,
        };
      },
    });
    assert.equal(result.schema, 'agent-soak-run/1');
    assert.equal(result.verdict, 'pass');
    assert.equal(result.stepsCompleted, 60);
    assert.ok(
      exercisedFeatures.size >= 25,
      `expected broad feature coverage, got ${exercisedFeatures.size}`,
    );
    for (const kind of FAULT_KINDS) {
      assert.ok(injected.includes(kind), `expected fault kind ${kind} to be injected`);
    }
    const history = readSoakHistory(historyPath);
    assert.equal(history.length, 1);
    const section = soakSection(history);
    const lines = formatSoakSection(section);
    assert.ok(lines[0].startsWith('8 agent soak'));
    assert.ok(lines.some((l) => l.includes('pass')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nightly systemd timer and service exist for daily isolated verify-cairn agent soak', () => {
  const svcPath = join(REPO_ROOT, 'infra/systemd/cairn-agent-soak.service');
  const timerPath = join(REPO_ROOT, 'infra/systemd/cairn-agent-soak.timer');
  assert.ok(existsSync(svcPath), 'cairn-agent-soak.service exists');
  assert.ok(existsSync(timerPath), 'cairn-agent-soak.timer exists');
  const svc = readFileSync(svcPath, 'utf8');
  const timer = readFileSync(timerPath, 'utf8');
  assert.match(svc, /agent-soak-fuzz\.mjs --verify-stack --sync-issues/);
  assert.match(svc, /ExecStartPre=%h\/cairn-eval\/eval-checkout\.sh/);
  assert.match(timer, /OnCalendar=/);
});

test('checkSoakInvariants flags server RSS >1.5x, orphan processes, and server crashes', () => {
  const findings = checkSoakInvariants({
    unhandledErrors: [{ step: 2, source: 'crash', message: 'server exited code=1' }],
    orphanProcesses: [{ step: 4, pid: 99999, source: 'ps', command: 'node stray-daemon' }],
    serverRssSamplesMb: [45, 50, 62, 82],
    seed: 21399,
  });
  const types = new Set(findings.map((f) => f.invariant));
  assert.ok(types.has('server_crash'));
  assert.ok(types.has('orphan_process'));
  assert.ok(types.has('memory_growth_unbounded'));
  assert.ok(
    findings.every(
      (f) => f.reproCommand.includes('--verify-stack') && f.reproCommand.includes('--seed 21399'),
    ),
  );
});

test('soakSection and evaluateProductionSlos surface daily verify-stack RSS growth, orphans, and fault coverage', () => {
  const section = soakSection([
    {
      startedAt: '2026-12-16T01:00:00Z',
      mode: 'verify-stack',
      verdict: 'fail',
      durationMs: 32_000,
      stepsCompleted: 20,
      featuresCovered: 20,
      featuresTotal: 47,
      faultsInjected: 5,
      faultKindsCovered: [...FAULT_KINDS],
      maxServerRssMb: 96.4,
      serverRssGrowthRatio: 1.72,
      orphanCount: 1,
      stuckTaskCount: 0,
      crashCount: 0,
      findings: [
        {
          invariant: 'unhandled_error',
          step: 5,
          detail: 'server: GET /api/schedules HTTP 500',
          reproCommand:
            'node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed 42 --max-steps 5',
        },
      ],
      seed: 42,
    },
  ]);
  assert.equal(section.latestMode, 'verify-stack');
  assert.equal(section.latestServerRssGrowthRatio, 1.72);
  assert.equal(section.latestOrphanCount, 1);
  assert.equal(section.latestFindings.length, 1);

  const lines = formatSoakSection(section);
  assert.ok(lines.some((l) => l.includes('live:FAIL(1)')));
  assert.ok(lines.some((l) => l.includes('server RSS 1.72x')));
  assert.ok(lines.some((l) => l.includes('orphans 1')));
  assert.ok(lines.some((l) => l.includes('faults 5/5')));

  const slos = evaluateProductionSlos({
    taskRuns: { successRateExcludingStops: 1.0 },
    topFailures: [],
    agentSoak: section,
  });
  assert.equal(slos.ok, false);
  assert.ok(slos.breaches.some((b) => b.slo === 'soak_server_rss_growth_ratio'));
  assert.ok(slos.breaches.some((b) => b.slo === 'soak_orphan_processes'));
});

test('the fault proxy closes even when a client keeps its half of a finished connection open', {
  timeout: 5_000,
}, async (t) => {
  const upstream = createServer((socket) => socket.end());
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
  const proxy = await startTcpFaultProxy('127.0.0.1', upstream.address().port);
  const client = connect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true });
  t.after(() => {
    client.destroy();
    upstream.close();
  });
  client.resume();
  await once(client, 'end');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  await proxy.close();
});
