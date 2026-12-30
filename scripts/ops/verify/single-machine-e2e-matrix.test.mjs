import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  analyzeFrameNonWhite,
  evaluateBrowserScreenE2e,
  evaluateSingleMachineMatrix,
  evaluateTaskLifecycleRecovery,
  evaluateThreeTierAccountMatrix,
  evaluateUpdaterSidecarParity,
  SINGLE_MACHINE_MATRIX_IDS,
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
