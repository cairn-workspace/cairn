import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateCutoverReadiness, formatCutoverChecklist } from './cutover-readiness.mjs';

test('evaluateCutoverReadiness detects blockers and computes comparative metrics', () => {
  const result = evaluateCutoverReadiness({
    prodHealth: {
      ok: false,
      checks: [
        { id: 'server-user-me', ok: true, detail: 'status=200' },
        { id: 'prod-deploy-sha', ok: true, detail: 'a73e3b0ae35e189edfb9e71ac22413172d928e46' },
        { id: 'coordinator-core-tools', ok: true, detail: 'offered=33' },
        {
          id: 'runner-current:Ians-Mac-mini.local',
          ok: false,
          detail: 'protocol=6 release=0.1.1326 floor protocol=6 latestRelease=0.1.1327',
        },
        { id: 'runner-current:tw-dev', ok: true, detail: 'release=0.1.1327' },
      ],
      errors: ['Runner stale on Ians-Mac-mini.local'],
    },
    velocity: {
      window: {
        before: {
          hours: 6,
          completedReviews: 26,
          completedReviewsPerHour: 4.33,
          mainCommits: 19,
          mainCommitsPerHour: 3.17,
          implToReviewMinutes: { median: 640.64 },
        },
        after: {
          hours: 7.94,
          completedReviews: 38,
          completedReviewsPerHour: 4.79,
          mainCommits: 51,
          mainCommitsPerHour: 6.42,
          implToReviewMinutes: { median: 19.49 },
        },
      },
      board: {
        openRows: 58,
        statusCounts: {
          未开始: 38,
          进行中_implement: 8,
          进行中_review: 2,
          观察中: 1,
          卡住: 1,
          重开: 1,
        },
      },
    },
    dogfood: {
      tasksTotal: 5,
      tasksPassed: 5,
      manualEdits: 0,
      totalMinutes: 296.4,
      totalTools: 1342,
      inputTokens: 48271270,
      cachedInputPct: 95.2,
      incrementalApiCostUsd: 0,
      model: 'antigravity/gemini-4-neon',
    },
    evalGate: {
      scenariosTotal: 9,
      scenariosPassing3x: 9,
      examCasesTotal: 23,
      examCasesPassing: 23,
      faultInjectionTotal: 24,
      faultInjectionPassing: 24,
    },
    qaLoops: {
      s213: { ready: false, status: '未开始' },
      s214: { ready: true, status: 'done-s214.md' },
      s215: { ready: true, status: 'done-s215.md' },
      s217: { ready: true, status: '进行中_review' },
    },
    qaTimers: [
      { unit: 'cairn-agent-soak.timer', active: true, lastFailed: false },
      { unit: 'cairn-main-path-probe.timer', active: true, lastFailed: true },
    ],
  });

  assert.equal(result.readyToArchiveBoard, false);
  assert.ok(result.blockers.some((b) => b.includes('未开始')));
  assert.ok(result.blockers.some((b) => b.includes('s213')));
  assert.ok(result.blockers.some((b) => b.includes('Ians-Mac-mini.local')));
  assert.equal(result.metrics.cairnDogfood.successRatePct, 100);
  assert.equal(result.metrics.cairnDogfood.incrementalApiCostUsd, 0);
  assert.equal(result.metrics.board.afterReviewsPerHour, 4.79);

  const md = formatCutoverChecklist(result);
  assert.match(md, /Cutover Checklist/i);
  assert.match(md, /antigravity\/gemini-4-neon/);
});

test('evaluateCutoverReadiness returns readyToArchiveBoard=true only when all gates pass', () => {
  const result = evaluateCutoverReadiness({
    prodHealth: {
      ok: true,
      checks: [
        { id: 'server-user-me', ok: true, detail: 'status=200' },
        { id: 'prod-deploy-sha', ok: true, detail: 'abc' },
        { id: 'coordinator-core-tools', ok: true, detail: 'offered=33' },
      ],
      errors: [],
    },
    velocity: {
      window: {
        before: {
          completedReviewsPerHour: 4.3,
          mainCommitsPerHour: 3.1,
          implToReviewMinutes: { median: 600 },
        },
        after: {
          completedReviewsPerHour: 5.0,
          mainCommitsPerHour: 6.5,
          implToReviewMinutes: { median: 20 },
        },
      },
      board: {
        openRows: 1,
        statusCounts: { 进行中_review: 1 },
      },
    },
    dogfood: {
      tasksTotal: 5,
      tasksPassed: 5,
      manualEdits: 0,
      totalMinutes: 296.4,
      totalTools: 1342,
      inputTokens: 48271270,
      cachedInputPct: 95.2,
      incrementalApiCostUsd: 0,
      model: 'antigravity/gemini-4-neon',
    },
    evalGate: {
      scenariosTotal: 9,
      scenariosPassing3x: 9,
      examCasesTotal: 23,
      examCasesPassing: 23,
      faultInjectionTotal: 24,
      faultInjectionPassing: 24,
    },
    qaLoops: {
      s213: { ready: true, status: 'done-s213.md' },
      s214: { ready: true, status: 'done-s214.md' },
      s215: { ready: true, status: 'done-s215.md' },
      s217: { ready: true, status: 'done-s217.md' },
    },
    qaTimers: [{ unit: 'cairn-agent-soak.timer', active: true, lastFailed: false }],
  });

  assert.equal(result.readyToArchiveBoard, true);
  assert.deepEqual(result.blockers, []);
});

test('eval-checkout.sh falls back to secondary remote when primary LOCAL_REPO lacks DEPLOYED_SHA', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-eval-checkout-test-'));
  try {
    const upstream = path.join(tmp, 'upstream');
    const staleLocal = path.join(tmp, 'stale-local');
    const checkout = path.join(tmp, 'checkout');
    const shaFile = path.join(tmp, 'DEPLOYED_SHA');

    execFileSync('git', ['init', '-b', 'main', upstream]);
    execFileSync('git', ['-C', upstream, 'config', 'user.name', 'test']);
    execFileSync('git', ['-C', upstream, 'config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(upstream, 'a.txt'), 'v1\n');
    execFileSync('git', ['-C', upstream, 'add', 'a.txt']);
    execFileSync('git', ['-C', upstream, 'commit', '-m', 'v1']);

    execFileSync('git', ['clone', '--quiet', upstream, staleLocal]);

    fs.writeFileSync(path.join(upstream, 'a.txt'), 'v2\n');
    execFileSync('git', ['-C', upstream, 'add', 'a.txt']);
    execFileSync('git', ['-C', upstream, 'commit', '-m', 'v2']);
    const targetSha = execFileSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    fs.writeFileSync(shaFile, `${targetSha}\n`);

    const scriptPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'eval-checkout.sh',
    );
    const out = execFileSync('bash', [scriptPath], {
      env: {
        ...process.env,
        CAIRN_LOCAL_REPO: staleLocal,
        CAIRN_FALLBACK_REPO: upstream,
        CAIRN_EVAL_CHECKOUT: checkout,
        CAIRN_DEPLOYED_SHA_FILE: shaFile,
      },
      encoding: 'utf8',
    });
    assert.match(out, new RegExp(`eval checkout at ${targetSha}`));
    const checkedOutSha = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(checkedOutSha, targetSha);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
