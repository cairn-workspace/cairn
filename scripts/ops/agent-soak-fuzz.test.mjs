import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  checkSoakInvariants,
  createSeededRng,
  DEFAULT_TAURI_IDLE_RSS_LIMIT_MB,
  FAULT_KINDS,
  generateFuzzPayload,
  loadFeatureMapModel,
  runSoakSession,
} from './agent-soak-fuzz.mjs';
import { formatSoakSection, readSoakHistory, soakSection } from './self-use-soak-section.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const FEATURE_MAP_PATH = join(REPO_ROOT, '.agents/skills/verify-cairn/feature-map.json');

test('loadFeatureMapModel loads all s167 feature-map entries without drift', () => {
  const model = loadFeatureMapModel(FEATURE_MAP_PATH);
  assert.ok(model.features.length >= 47, `expected >=47 features, got ${model.features.length}`);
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

test('checkSoakInvariants flags all 7 required failure classes with minimal repro', () => {
  assert.equal(DEFAULT_TAURI_IDLE_RSS_LIMIT_MB, 120);
  const findings = checkSoakInvariants({
    blankScreens: [{ step: 3, route: '/app/tasks' }],
    unhandledErrors: [{ step: 4, source: 'console', message: 'TypeError: boom' }],
    stuckTasks: [{ step: 7, taskId: 'todo-9', waitMs: 180_000, reason: null }],
    messageAnomalies: [{ step: 8, kind: 'duplicate', clientMessageId: 'msg-1' }],
    tauriIdleRssSamplesMb: [92, 121.4],
    serverHeapSamplesMb: [100, 120, 145, 190],
    featureFailures: [{ step: 11, featureId: 'tasks', detail: 'HTTP 500' }],
    seed: 777,
  });
  const types = new Set(findings.map((f) => f.invariant));
  for (const expected of [
    'blank_screen',
    'unhandled_error',
    'stuck_task_no_reason',
    'lost_or_duplicated_message',
    'tauri_idle_rss_exceeded',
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
      featureMapPath: FEATURE_MAP_PATH,
      resultsPath: historyPath,
      seed: 20261213,
      maxSteps: 60,
      durationMs: 10_000,
      faultEverySteps: 10,
      runners: ['tw-dev-linux', 'macmini-tauri', 'temp-home-client'],
      executeStep: async ({ feature, fuzz, fault }) => {
        exercisedFeatures.add(feature.id);
        if (fault) injected.push(fault);
        return {
          ok: true,
          blankScreen: false,
          unhandledError: null,
          stuckTask: null,
          messageAnomaly: null,
          tauriIdleRssMb: 88.5,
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

test('nightly systemd timer and service exist for agent soak', () => {
  const svcPath = join(REPO_ROOT, 'scripts/ops/systemd/cairn-agent-soak.service');
  const timerPath = join(REPO_ROOT, 'scripts/ops/systemd/cairn-agent-soak.timer');
  assert.ok(existsSync(svcPath), 'cairn-agent-soak.service exists');
  assert.ok(existsSync(timerPath), 'cairn-agent-soak.timer exists');
  const svc = readFileSync(svcPath, 'utf8');
  const timer = readFileSync(timerPath, 'utf8');
  assert.match(svc, /(?:coverage-fuzz-sim|agent-soak-fuzz)\.mjs/);
  assert.match(timer, /OnCalendar=/);
});
