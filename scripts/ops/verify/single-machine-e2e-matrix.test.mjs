import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  analyzeFrameNonWhite,
  buildSingleMachineMatrixTemplate,
  evaluateBrowserScreenE2e,
  evaluateSingleMachineMatrix,
  evaluateTaskLifecycleRecovery,
  evaluateThreeTierAccountMatrix,
  evaluateUpdaterSidecarParity,
  formatSingleMachineMatrixMarkdown,
  SINGLE_MACHINE_MATRIX_IDS,
  verifyRepoMatrixContracts,
  verifyRepoPresetLabelsAndEndpoints,
} from './single-machine-e2e-matrix.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function makeRenderedFrame(width = 16, height = 16) {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      buf[i] = (x * 17 + y * 9) % 256;
      buf[i + 1] = (x * 5 + y * 23) % 256;
      buf[i + 2] = (x * 13 + y * 11) % 256;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function makeSolidFrame(r, g, b, count = 256) {
  const buf = new Uint8Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

test('SINGLE_MACHINE_MATRIX_IDS lists all four required failure matrices', () => {
  assert.deepEqual(SINGLE_MACHINE_MATRIX_IDS, [
    'updater-sidecar-parity',
    'live-browser-screen',
    'task-lifecycle-recovery',
    'three-tier-account-matrix',
  ]);
});

test('evaluateUpdaterSidecarParity validates macOS/Windows parity and catches drift/leftovers/inode loss', () => {
  assert.equal(
    evaluateUpdaterSidecarParity({
      platform: 'darwin',
      appVersion: '0.2.9',
      serverVersion: '0.2.9',
      runnerVersion: '0.2.9',
      leftoverOldProcessCount: 0,
      leftoverOldDirCount: 0,
      truncatedArchiveRejected: true,
      lockedFileRollbackClean: true,
      beforeAppInode: 424242,
      afterAppInode: 424242,
    }).ok,
    true,
  );
  assert.equal(
    evaluateUpdaterSidecarParity({
      platform: 'win32',
      appVersion: '0.2.9',
      serverVersion: '0.2.9',
      runnerVersion: '0.2.9',
      leftoverOldProcessCount: 0,
      leftoverOldDirCount: 0,
      truncatedArchiveRejected: true,
      lockedFileRollbackClean: true,
    }).ok,
    true,
  );
  const badMac = evaluateUpdaterSidecarParity({
    platform: 'darwin',
    appVersion: '0.2.9',
    serverVersion: '0.2.8',
    runnerVersion: '0.2.9',
    leftoverOldProcessCount: 1,
    leftoverOldDirCount: 2,
    truncatedArchiveRejected: false,
    lockedFileRollbackClean: false,
    beforeAppInode: 100,
    afterAppInode: 200,
  });
  assert.equal(badMac.ok, false);
  assert.ok(badMac.failures.some((f) => f.includes('serverVersion')));
  assert.ok(badMac.failures.some((f) => f.includes('inode')));
});

test('analyzeFrameNonWhite rejects empty/malformed/solid frames and accepts rendered UI frames', () => {
  assert.equal(analyzeFrameNonWhite(new Uint8Array(0)).ok, false);
  assert.equal(analyzeFrameNonWhite(new Uint8Array(5)).ok, false);
  assert.equal(analyzeFrameNonWhite(makeSolidFrame(255, 255, 255)).ok, false);
  assert.equal(analyzeFrameNonWhite(makeSolidFrame(0, 0, 0)).ok, false);
  const ui = analyzeFrameNonWhite(makeRenderedFrame());
  assert.equal(ui.ok, true);
  assert.ok(ui.variance > 12 && ui.entropyBits > 1.0);
});

test('evaluateBrowserScreenE2e verifies HTTP 101, non-white first frame, click ack, and zero zombies', () => {
  assert.equal(
    evaluateBrowserScreenE2e({
      wsStatus: 101,
      originNullBlocked: false,
      firstFramePixels: makeRenderedFrame(),
      clickAck: true,
      cleanClose: true,
      zombieChromeCount: 0,
    }).ok,
    true,
  );
  const fail = evaluateBrowserScreenE2e({
    wsStatus: 403,
    originNullBlocked: true,
    firstFramePixels: makeSolidFrame(255, 255, 255),
    clickAck: false,
    cleanClose: false,
    zombieChromeCount: 2,
  });
  assert.equal(fail.ok, false);
  assert.ok(fail.failures.some((f) => f.includes('wsStatus')));
  assert.ok(fail.failures.some((f) => f.includes('zombieChromeCount')));
});

test('evaluateTaskLifecycleRecovery enforces ordered mid-flight steer, restart, promotion, and archive/unarchive', () => {
  assert.equal(
    evaluateTaskLifecycleRecovery({
      completedPhases: [
        'dispatch',
        'mid_flight_steer',
        'ask_user_approval',
        'restart_recovery',
        'promote_and_handoff',
        'archive_readonly',
        'unarchive_resume',
      ],
      steerVerbatimPreserved: true,
      steerAttachmentPreserved: true,
      sourceTodoIdPreserved: true,
      archiveRejectedWrite: true,
      resumedAfterUnarchive: true,
    }).ok,
    true,
  );
  const fail = evaluateTaskLifecycleRecovery({
    completedPhases: ['dispatch', 'archive_readonly', 'mid_flight_steer'],
    steerVerbatimPreserved: false,
    steerAttachmentPreserved: false,
    sourceTodoIdPreserved: false,
    archiveRejectedWrite: false,
    resumedAfterUnarchive: false,
  });
  assert.equal(fail.ok, false);
  assert.ok(fail.failures.some((f) => f.includes('missing phase')));
});

test('evaluateThreeTierAccountMatrix validates Tier 1/2/3, MiniMax CN hints, quota sync, and duplicate model guards', () => {
  assert.equal(
    evaluateThreeTierAccountMatrix({
      subscriptionCli: {
        provider: 'doubao',
        model: 'doubao/person-deepseek-v4-1-flash-261017',
        authenticated: true,
        realResponseOk: true,
      },
      apiKey: {
        provider: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        presetLabel: 'MiniMax CN',
        globalPresetBaseUrl: 'https://api.minimax.io/anthropic',
        globalPresetLabel: 'MiniMax',
        presetModelsAvailable: true,
        keyEditOk: true,
        keyDeleteOk: true,
      },
      combined: {
        subscriptionReady: true,
        apiKeyReady: true,
        configCollisionCount: 0,
        authCollisionCount: 0,
      },
      localModelsDeferred: true,
      quotaSync: {
        pendingObserved: true,
        http429PreservesLimited: true,
        thrownErrorMapsToProbeFailed: true,
      },
      visibleModelNames: ['doubao/person-deepseek-v4-1-flash-261017', 'minimax-cn/MiniMax-M1'],
    }).ok,
    true,
  );
  const fail = evaluateThreeTierAccountMatrix({
    subscriptionCli: { provider: '', model: '', authenticated: false, realResponseOk: false },
    apiKey: {
      provider: 'minimax-cn',
      baseUrl: 'https://api.minimax.io/anthropic',
      presetLabel: 'MiniMax',
      globalPresetBaseUrl: 'https://api.minimax.io/anthropic',
      globalPresetLabel: 'MiniMax',
      presetModelsAvailable: false,
      keyEditOk: false,
      keyDeleteOk: false,
    },
    combined: {
      subscriptionReady: false,
      apiKeyReady: false,
      configCollisionCount: 1,
      authCollisionCount: 1,
    },
    localModelsDeferred: false,
    quotaSync: {
      pendingObserved: false,
      http429PreservesLimited: false,
      thrownErrorMapsToProbeFailed: false,
    },
    visibleModelNames: ['MiniMax-M1', 'MiniMax-M1'],
  });
  assert.equal(fail.ok, false);
  assert.ok(fail.failures.some((f) => f.includes('duplicate visible model')));
});

test('verifyRepoPresetLabelsAndEndpoints, CLI --check-repo, and fail-closed aggregation', () => {
  assert.equal(verifyRepoPresetLabelsAndEndpoints(REPO_ROOT).ok, true);
  const cli = spawnSync(
    process.execPath,
    [
      resolve(REPO_ROOT, 'scripts/ops/verify/single-machine-e2e-matrix.mjs'),
      '--check-repo',
      '--json',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.matrices, SINGLE_MACHINE_MATRIX_IDS);
  const missing = evaluateSingleMachineMatrix({});
  assert.equal(missing.ok, false);
  assert.equal(missing.failedMatrices.length, 4);
});

function makeValidMatrixReport() {
  return {
    updaterSidecarParity: {
      platform: 'darwin',
      appVersion: '0.1.0',
      serverVersion: '0.1.0',
      runnerVersion: '0.1.0',
      leftoverOldProcessCount: 0,
      leftoverOldDirCount: 0,
      truncatedArchiveRejected: true,
      lockedFileRollbackClean: true,
      beforeAppInode: 42,
      afterAppInode: 42,
    },
    liveBrowserScreen: {
      wsStatus: 101,
      originNullBlocked: false,
      firstFramePixels: Array.from(makeRenderedFrame(16, 16)),
      clickAck: true,
      cleanClose: true,
      zombieChromeCount: 0,
    },
    taskLifecycleRecovery: {
      completedPhases: [
        'dispatch',
        'mid_flight_steer',
        'ask_user_approval',
        'restart_recovery',
        'promote_and_handoff',
        'archive_readonly',
        'unarchive_resume',
      ],
      steerVerbatimPreserved: true,
      steerAttachmentPreserved: true,
      sourceTodoIdPreserved: true,
      archiveRejectedWrite: true,
      resumedAfterUnarchive: true,
    },
    threeTierAccountMatrix: {
      subscriptionCli: {
        provider: 'codebuddy',
        model: 'hy4flash-free',
        authenticated: true,
        realResponseOk: true,
      },
      apiKey: {
        provider: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        presetLabel: 'MiniMax CN',
        globalPresetBaseUrl: 'https://api.minimax.io/anthropic',
        globalPresetLabel: 'MiniMax',
        presetModelsAvailable: true,
        keyEditOk: true,
        keyDeleteOk: true,
      },
      combined: {
        subscriptionReady: true,
        apiKeyReady: true,
        configCollisionCount: 0,
        authCollisionCount: 0,
      },
      localModelsDeferred: true,
      quotaSync: {
        pendingObserved: true,
        http429PreservesLimited: true,
        thrownErrorMapsToProbeFailed: true,
      },
      visibleModelNames: ['codebuddy/hy4flash-free', 'minimax-cn/MiniMax-M4'],
    },
  };
}

test('CLI --input evaluates full 4-matrix JSON reports and fails closed on missing or invalid input', () => {
  const scriptPath = resolve(REPO_ROOT, 'scripts/ops/verify/single-machine-e2e-matrix.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cairn-e2e-matrix-'));
  try {
    const validPath = join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify(makeValidMatrixReport()));
    const okRun = spawnSync(process.execPath, [scriptPath, '--input', validPath, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    const okParsed = JSON.parse(okRun.stdout);
    assert.equal(okParsed.ok, true);
    assert.deepEqual(okParsed.failedMatrices, []);

    const partial = makeValidMatrixReport();
    partial.updaterSidecarParity.leftoverOldProcessCount = 2;
    const failPath = join(dir, 'fail.json');
    writeFileSync(failPath, JSON.stringify(partial));
    const failRun = spawnSync(process.execPath, [scriptPath, '--input', failPath, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(failRun.status, 1);
    const failParsed = JSON.parse(failRun.stdout);
    assert.equal(failParsed.ok, false);
    assert.deepEqual(failParsed.failedMatrices, ['updater-sidecar-parity']);

    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, '{not-json');
    const badRun = spawnSync(process.execPath, [scriptPath, '--input', badPath, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(badRun.status, 1);

    const missingRun = spawnSync(
      process.execPath,
      [scriptPath, '--input', join(dir, 'missing.json'), '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(missingRun.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRepoPresetLabelsAndEndpoints detects missing MiniMax global label and duplicate visible labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-e2e-presets-'));
  try {
    const modelsDir = join(dir, 'packages/shared/src/models');
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(
      join(modelsDir, 'provider-preset-labels.ts'),
      "export const PROVIDER_PRESET_LABELS = { 'minimax-cn': 'MiniMax CN', openai: 'OpenAI', dup: 'OpenAI' };",
    );
    writeFileSync(
      join(modelsDir, 'provider-preset-meta.ts'),
      "const m = { minimax: { baseUrl: 'https://api.minimax.io/anthropic' }, 'minimax-cn': { baseUrl: 'https://api.minimaxi.com/anthropic' } };",
    );
    const res = verifyRepoPresetLabelsAndEndpoints(dir);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('MiniMax')));
    assert.ok(res.failures.some((f) => f.includes('duplicate preset label')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all four matrix evaluators reject mocked evidence (zero mocks required)', () => {
  const frame = makeRenderedFrame();
  assert.equal(
    evaluateUpdaterSidecarParity({
      mocked: true,
      platform: 'win32',
      appVersion: '0.1.9999',
      serverVersion: '0.1.9999',
      runnerVersion: '0.1.9999',
      leftoverOldProcessCount: 0,
      leftoverOldDirCount: 0,
      truncatedArchiveRejected: true,
      lockedFileRollbackClean: true,
    }).ok,
    false,
  );
  assert.equal(
    evaluateBrowserScreenE2e({
      mocked: true,
      wsStatus: 101,
      originNullBlocked: false,
      firstFramePixels: frame,
      clickAck: true,
      cleanClose: true,
      zombieChromeCount: 0,
    }).ok,
    false,
  );
  assert.equal(
    evaluateTaskLifecycleRecovery({
      mocked: true,
      completedPhases: [
        'dispatch',
        'mid_flight_steer',
        'ask_user_approval',
        'restart_recovery',
        'promote_and_handoff',
        'archive_readonly',
        'unarchive_resume',
      ],
      steerVerbatimPreserved: true,
      steerAttachmentPreserved: true,
      sourceTodoIdPreserved: true,
      archiveRejectedWrite: true,
      resumedAfterUnarchive: true,
    }).ok,
    false,
  );
  assert.equal(
    evaluateThreeTierAccountMatrix({
      mocked: true,
      subscriptionCli: {
        provider: 'codebuddy',
        model: 'codebuddy/hy4flash-free',
        authenticated: true,
        realResponseOk: true,
      },
      apiKey: {
        provider: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/anthropic',
        presetLabel: 'MiniMax CN',
        globalPresetBaseUrl: 'https://api.minimax.io/anthropic',
        globalPresetLabel: 'MiniMax',
        presetModelsAvailable: true,
        keyEditOk: true,
        keyDeleteOk: true,
      },
      combined: {
        subscriptionReady: true,
        apiKeyReady: true,
        configCollisionCount: 0,
        authCollisionCount: 0,
      },
      localModelsDeferred: true,
      quotaSync: {
        pendingObserved: true,
        http429PreservesLimited: true,
        thrownErrorMapsToProbeFailed: true,
      },
      visibleModelNames: ['codebuddy/hy4flash-free', 'MiniMax-M2.7'],
    }).ok,
    false,
  );
});

test('CLI --init-template, --input --out, markdown formatter, and verifyRepoMatrixContracts', () => {
  const repoContracts = verifyRepoMatrixContracts(REPO_ROOT);
  assert.equal(repoContracts.ok, true, repoContracts.failures.join('; '));
  assert.deepEqual(repoContracts.missingScripts, []);

  const dir = mkdtempSync(join(tmpdir(), 'cairn-e2e-template-'));
  const scriptPath = resolve(REPO_ROOT, 'scripts/ops/verify/single-machine-e2e-matrix.mjs');
  try {
    const tplPath = join(dir, 'nested/rc-template.json');
    const initRun = spawnSync(process.execPath, [scriptPath, '--init-template', '--out', tplPath], {
      encoding: 'utf8',
    });
    assert.equal(initRun.status, 0, initRun.stderr);
    const tpl = JSON.parse(readFileSync(tplPath, 'utf8'));
    assert.equal(tpl.updaterSidecarParity.mocked, false);
    assert.equal(tpl.liveBrowserScreen.mocked, false);
    assert.equal(tpl.taskLifecycleRecovery.mocked, false);
    assert.equal(tpl.threeTierAccountMatrix.mocked, false);

    const reportPath = join(dir, 'out/report.json');
    const failRun = spawnSync(
      process.execPath,
      [scriptPath, '--input', tplPath, '--out', reportPath],
      { encoding: 'utf8' },
    );
    assert.equal(failRun.status, 1);
    assert.match(failRun.stdout, /Verdict: NO_GO/);
    const writtenReport = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(writtenReport.ok, false);
    assert.equal(writtenReport.failedMatrices.length, 4);

    const md = formatSingleMachineMatrixMarkdown(writtenReport);
    assert.match(md, /\| updater-sidecar-parity \| FAIL \|/);
    assert.equal(buildSingleMachineMatrixTemplate().schemaVersion, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
