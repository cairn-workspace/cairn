import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ACTIVE_PROBE_RUNNERS,
  appendProbeRun,
  assertSafeProbeBranch,
  buildProbeBranchName,
  checkMacbookHealthReadOnly,
  DEFAULT_AGENT_PASSAGE_SCRIPT,
  evaluateProbeRun,
  extractProbeFailureCause,
  formatProbeSection,
  PROBE_STEPS,
  parsePassageHealthOutput,
  readProbeHistory,
  runMainPathProbe,
  selectModelChain,
  summarizeProbeProgress,
} from './main-path-probe.mjs';

it('runs the agent-passage script of its own tree', () => {
  assert.ok(existsSync(DEFAULT_AGENT_PASSAGE_SCRIPT), DEFAULT_AGENT_PASSAGE_SCRIPT);
});

function makePassingSteps(baseMs = 1000) {
  return Object.fromEntries(
    PROBE_STEPS.map((step, i) => [step, { pass: true, durationMs: baseMs + i * 250 }]),
  );
}

function makePassingRun(dateStr = '2026-12-13', overrides = {}) {
  return {
    runId: `run-${dateStr}`,
    startedAt: `${dateStr}T01:00:00.000Z`,
    finishedAt: `${dateStr}T01:02:00.000Z`,
    branch: `probe/${dateStr}`,
    modelChain: selectModelChain(),
    runners: {
      'tw-dev': {
        landedSha: 'a1943ca37429',
        totalDurationMs: 42_000,
        steps: makePassingSteps(2000),
      },
      'Ians-Mac-mini': {
        landedSha: 'b2054db48530',
        totalDurationMs: 51_000,
        steps: makePassingSteps(3000),
      },
    },
    macbook: {
      ok: true,
      readOnly: true,
      dispatchedTasks: 0,
      sha: 'a1943ca37429',
      version: '0.2.0-hot.20261213132558.ga1943ca',
    },
    ...overrides,
  };
}

describe('s177-main-path-probe-daily', () => {
  it('builds probe/<YYYY-MM-DD> branch names and never allows main', () => {
    assert.equal(buildProbeBranchName('2026-12-13'), 'probe/2026-12-13');
    assert.equal(buildProbeBranchName(new Date('2026-12-14T15:00:00Z')), 'probe/2026-12-14');
    assert.throws(() => assertSafeProbeBranch('main'), /never main/i);
    assert.throws(() => assertSafeProbeBranch('master'), /never main/i);
    assert.throws(() => assertSafeProbeBranch('release/prod'), /never main/i);
  });

  it('returns the exact test model fallback chain and active runners', () => {
    assert.deepEqual(selectModelChain(), [
      'opencode-go/iceman-contributor-free',
      'opencode/deepseek-v4.1-flash-free',
      'opencode-go/deepseek-v4.1-flash',
    ]);
    assert.deepEqual(ACTIVE_PROBE_RUNNERS, ['tw-dev', 'Ians-Mac-mini']);
  });

  it('enforces the MacBook read-only invariant and never allows dispatching tasks to MacBook', () => {
    const enrolledMacbookRun = makePassingRun('2026-12-13', {
      runners: {
        ...makePassingRun().runners,
        'Ians-MacBook-Air': {
          landedSha: 'deadbeef',
          totalDurationMs: 1000,
          steps: makePassingSteps(100),
        },
      },
    });
    const evalRes = evaluateProbeRun(enrolledMacbookRun);
    assert.equal(evalRes.pass, false);
    assert.equal(evalRes.readOnlyVerified, false);

    const cause = extractProbeFailureCause(enrolledMacbookRun);
    assert.equal(cause?.code, 'main_path_probe.macbook_readonly_violation');
    assert.ok(cause?.labels.includes('auto:failure'));
  });

  it('extracts normalized s174 failure cause when a runner step fails', () => {
    const failedRun = makePassingRun('2026-12-13');
    failedRun.runners['Ians-Mac-mini'].steps.gate = {
      pass: false,
      durationMs: 1400,
      error: 'vitest failed on commit a1943ca37',
    };
    const evalRes = evaluateProbeRun(failedRun);
    assert.equal(evalRes.pass, false);
    assert.deepEqual(evalRes.failedRunners, ['Ians-Mac-mini']);

    const cause = extractProbeFailureCause(failedRun);
    assert.equal(cause?.code, 'main_path_probe.gate_failed');
    assert.equal(cause?.runner, 'Ians-Mac-mini');
    assert.equal(cause?.step, 'gate');
    assert.ok(cause?.fingerprint.includes('Ians-Mac-mini:gate:'));
  });

  it('aggregates last 7 runs pass rate, step p50/max timings, and formats section 10', () => {
    const runs = [
      makePassingRun('2026-12-07'),
      makePassingRun('2026-12-08'),
      makePassingRun('2026-12-09'),
      makePassingRun('2026-12-10'),
      makePassingRun('2026-12-11'),
      makePassingRun('2026-12-12'),
      makePassingRun('2026-12-13'),
    ];
    const summary = summarizeProbeProgress(runs, 0.667);
    assert.equal(summary.totalRecent, 7);
    assert.equal(summary.passedRecent, 7);
    assert.equal(summary.passRatePct, 100);
    assert.equal(summary.prodTaskSuccessPct, 66.7);

    const text = formatProbeSection(summary);
    assert.ok(text.includes('10 main-path probe (last 7 runs, oldest first):'));
    assert.ok(text.includes('pass rate 100.0% (7/7), prod task success 66.7%'));
    assert.ok(text.includes('step timings (p50/max):'));
    assert.ok(text.includes('macbook: ok, sha=a1943ca37429'));
  });

  it('parses agent-passage health text output cleanly', () => {
    const parsed = parsePassageHealthOutput(
      'target prod ok\nversion=0.2.0-hot.20261213132558.ga1943ca\nRESULT PASS\n',
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.version, '0.2.0-hot.20261213132558.ga1943ca');
  });

  it('parses real agent-passage --json output, ignoring offline-only runner-current and project-local-path', () => {
    const prodJson = JSON.stringify({
      command: 'health',
      ok: false,
      effectiveSha: '3f1126f8902760ef741c72aca8ee1828444ee336',
      serverVersion: { version: '0.2.0', commit: '3f1126f' },
      machines: [
        { name: 'tw-dev', online: true },
        { name: 'macmini.local', online: true },
        { name: 'macbook.local', online: false },
      ],
      checks: [
        { id: 'server-user-me', ok: true, detail: 'status=200' },
        { id: 'prod-deploy-sha', ok: true, detail: '3f1126f8902760ef741c72aca8ee1828444ee336' },
        { id: 'runner-current:tw-dev', ok: true, detail: 'protocol=6 release=0.1.1341' },
        {
          id: 'runner-current:macbook.local',
          ok: false,
          detail: 'protocol=6 release=0.1.1327 floor protocol=6 latestRelease=0.1.1341',
        },
        {
          id: 'project-local-path',
          ok: false,
          detail: 'Cairn: main is 1 commit(s) behind origin/main',
        },
      ],
      errors: [
        'Runner stale on macbook.local: protocol=6 release=0.1.1327',
        'project localPath check failed: Cairn: main is 1 commit(s) behind origin/main',
      ],
    });
    const parsed = parsePassageHealthOutput(prodJson);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.sha, '3f1126f89027');
    assert.equal(parsed.version, '0.2.0');
    assert.equal(parsed.error, null);
  });

  it('fails with exact check error and real sha when an online runner or core prod check fails', () => {
    const failedJson = JSON.stringify({
      command: 'health',
      ok: false,
      effectiveSha: '3f1126f8902760ef741c72aca8ee1828444ee336',
      serverVersion: { version: '0.2.0', commit: '3f1126f' },
      machines: [{ name: 'tw-dev', online: true }],
      checks: [
        { id: 'server-user-me', ok: true, detail: 'status=200' },
        {
          id: 'runner-current:tw-dev',
          ok: false,
          detail: 'protocol=6 release=0.1.1300 latestRelease=0.1.1341',
        },
      ],
      errors: ['Runner stale on tw-dev: protocol=6 release=0.1.1300 latestRelease=0.1.1341'],
    });
    const parsed = parsePassageHealthOutput(failedJson);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.sha, '3f1126f89027');
    assert.match(parsed.error ?? '', /runner-current:tw-dev/);
  });

  it('checkMacbookHealthReadOnly passes --json and parses stdout even when agent-passage exits non-zero', async () => {
    let capturedArgs = [];
    const res = await checkMacbookHealthReadOnly({
      execFileFn: async (_cmd, args) => {
        capturedArgs = args;
        const err = new Error(
          'Command failed: node agent-passage.mjs health --target local --json',
        );
        err.stdout = JSON.stringify({
          command: 'health',
          ok: false,
          effectiveSha: '3f1126f8902760ef741c72aca8ee1828444ee336',
          serverVersion: { version: '0.2.0', commit: '3f1126f' },
          machines: [{ name: 'macbook.local', online: false }],
          checks: [
            { id: 'server-user-me', ok: true, detail: 'status=200' },
            { id: 'runner-current:macbook.local', ok: false, detail: 'release=0.1.1327' },
          ],
          errors: ['Runner stale on macbook.local'],
        });
        throw err;
      },
    });
    assert.ok(capturedArgs.includes('--json'));
    assert.equal(res.ok, true);
    assert.equal(res.sha, '3f1126f89027');
    assert.equal(res.readOnly, true);
    assert.equal(res.dispatchedTasks, 0);
  });

  it('runs a real isolated scratch-repo probe end-to-end and persists history atomically', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 's177-test-'));
    try {
      const historyPath = join(tmp, 'history.json');
      const res = await runMainPathProbe({
        date: '2026-12-13',
        historyPath,
        checkMacbookFn: async () => ({
          ok: true,
          readOnly: true,
          dispatchedTasks: 0,
          sha: 'a1943ca37',
          version: '0.2.0-hot.20261213132558.ga1943ca',
          checkedAt: '2026-12-13T14:00:00.000Z',
        }),
      });

      assert.equal(res.evaluation.pass, true);
      assert.equal(res.run.branch, 'probe/2026-12-13');
      assert.equal(res.run.runners['tw-dev'].steps.testPass.pass, true);
      assert.equal(res.run.runners['Ians-Mac-mini'].steps.testPass.pass, true);

      const stored = readProbeHistory(historyPath);
      assert.equal(stored.runs.length, 1);
      appendProbeRun(makePassingRun('2026-12-14'), historyPath);
      assert.equal(readProbeHistory(historyPath).runs.length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
