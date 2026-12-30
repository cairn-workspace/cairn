import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { machineSubtitleLine } from '../../apps/nsh/src/lib/machine-subtitle.ts';
import {
  BETA_GOLDEN_JOURNEYS,
  evaluateBetaGate,
  formatBetaGateMarkdown,
  validateJourneyCatalog,
} from './beta-golden-journeys.mjs';

test('offline machine subtitle does not duplicate hostname when title already shows it', () => {
  assert.equal(
    machineSubtitleLine({
      title: 'build-mac.local',
      spec: '',
      hostname: 'build-mac.local',
      id: 'm_1',
    }),
    '',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'Studio',
      spec: '',
      hostname: 'build-mac.local',
      id: 'm_1',
    }),
    'build-mac.local',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'build-mac.local',
      spec: 'macOS 15 · M4 Max',
      hostname: 'build-mac.local',
      id: 'm_1',
    }),
    'macOS 15 · M4 Max',
  );

  assert.equal(
    machineSubtitleLine({
      title: 'm_1',
      spec: '',
      hostname: '',
      id: 'm_1',
    }),
    '',
  );
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('BETA_GOLDEN_JOURNEYS defines all 5 zero-mock real-stack journeys', () => {
  assert.equal(BETA_GOLDEN_JOURNEYS.length, 5);
  const validation = validateJourneyCatalog(BETA_GOLDEN_JOURNEYS, REPO_ROOT);
  assert.equal(validation.ok, true, validation.errors.join('; '));

  const joinedText = BETA_GOLDEN_JOURNEYS.map(
    (j) => `${j.id} ${j.title} ${j.platforms.join(' ')} ${j.assertions.join(' ')}`,
  ).join('\n');

  assert.match(joinedText, /Windows NTFS/i);
  assert.match(joinedText, /macOS Dock inode/i);
  assert.match(joinedText, /API-key|provider/i);
  assert.match(joinedText, /mid-run steer/i);
  assert.match(joinedText, /archive/i);
  assert.match(joinedText, /WebSocket/i);
  assert.match(joinedText, /Tailscale/i);
  assert.match(joinedText, /MacBook/i);
  assert.match(joinedText, /Mac mini/i);
  assert.match(joinedText, /Linux/i);

  for (const journey of BETA_GOLDEN_JOURNEYS) {
    assert.equal(journey.zeroMocks, true);
    for (const rel of journey.referencedScripts) {
      assert.equal(existsSync(join(REPO_ROOT, rel)), true, `Missing referenced script: ${rel}`);
    }
  }
});

test('evaluateBetaGate returns GO only when all 5 journeys pass without mocks', () => {
  const allPass = Object.fromEntries(
    BETA_GOLDEN_JOURNEYS.map((j) => [
      j.id,
      { status: 'pass', mocked: false, durationMs: 4200, evidence: [`evidence/${j.id}.log`] },
    ]),
  );
  const go = evaluateBetaGate(allPass);
  assert.equal(go.decision, 'GO');
  assert.equal(go.passedCount, 5);
  assert.equal(go.totalCount, 5);
  assert.deepEqual(go.blockers, []);

  const md = formatBetaGateMarkdown(go);
  assert.match(md, /GO/);
  for (const j of BETA_GOLDEN_JOURNEYS) {
    assert.match(md, new RegExp(j.id));
  }
});

test('evaluateBetaGate fails closed on missing, failed, or mocked journeys', () => {
  const mockedOne = Object.fromEntries(
    BETA_GOLDEN_JOURNEYS.map((j, idx) => [
      j.id,
      { status: 'pass', mocked: idx === 1, durationMs: 1000, evidence: ['ok.log'] },
    ]),
  );
  const resMocked = evaluateBetaGate(mockedOne);
  assert.equal(resMocked.decision, 'NO_GO');
  assert.equal(resMocked.passedCount, 4);
  assert.ok(resMocked.blockers.some((b) => /mock/i.test(b)));

  const missingOne = { ...mockedOne };
  missingOne[BETA_GOLDEN_JOURNEYS[1].id] = {
    status: 'pass',
    mocked: false,
    durationMs: 1000,
    evidence: ['ok.log'],
  };
  delete missingOne[BETA_GOLDEN_JOURNEYS[4].id];
  const resMissing = evaluateBetaGate(missingOne);
  assert.equal(resMissing.decision, 'NO_GO');
  assert.equal(resMissing.passedCount, 4);
  assert.ok(resMissing.blockers.some((b) => b.includes(BETA_GOLDEN_JOURNEYS[4].id)));
});

test('CLI supports list --json, init-template, and verify exit codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beta-journeys-'));
  try {
    const cli = join(REPO_ROOT, 'scripts/testing/beta-golden-journeys.mjs');
    const listRun = spawnSync(process.execPath, [cli, 'list', '--json'], { encoding: 'utf8' });
    assert.equal(listRun.status, 0);
    const listed = JSON.parse(listRun.stdout);
    assert.equal(listed.length, 5);

    const tplPath = join(dir, 'template.json');
    const initRun = spawnSync(process.execPath, [cli, 'init-template', '--out', tplPath], {
      encoding: 'utf8',
    });
    assert.equal(initRun.status, 0);
    const tpl = JSON.parse(readFileSync(tplPath, 'utf8'));

    const failVerify = spawnSync(process.execPath, [cli, 'verify', '--input', tplPath], {
      encoding: 'utf8',
    });
    assert.equal(failVerify.status, 1);

    for (const id of Object.keys(tpl.journeys)) {
      tpl.journeys[id] = {
        status: 'pass',
        mocked: false,
        durationMs: 3000,
        evidence: [`${id}.log`],
      };
    }
    writeFileSync(tplPath, JSON.stringify(tpl, null, 2));
    const reportPath = join(dir, 'report.json');
    const passVerify = spawnSync(
      process.execPath,
      [cli, 'verify', '--input', tplPath, '--out', reportPath],
      { encoding: 'utf8' },
    );
    assert.equal(passVerify.status, 0);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.decision, 'GO');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('beta-golden-journeys verify --require-single-machine enforces 4-matrix gate fail-closed', () => {
  const validJourneys = Object.fromEntries(
    BETA_GOLDEN_JOURNEYS.map((j) => [
      j.id,
      { status: 'pass', mocked: false, durationMs: 1200, evidence: [`${j.id}.log`] },
    ]),
  );

  const missingMatrix = evaluateBetaGate(validJourneys, BETA_GOLDEN_JOURNEYS, {
    requireSingleMachine: true,
  });
  assert.equal(missingMatrix.decision, 'NO_GO');
  assert.ok(
    missingMatrix.blockers.some((b) => b.startsWith('single-machine:updater-sidecar-parity:')),
  );

  const frame = [];
  for (let i = 0; i < 64; i += 1) {
    frame.push((i * 19) % 256, (i * 37) % 256, (i * 53) % 256, 255);
  }
  const validSingleMachine = {
    updaterSidecarParity: {
      mocked: false,
      platform: 'darwin',
      appVersion: '0.1.9999',
      serverVersion: '0.1.9999',
      runnerVersion: '0.1.9999',
      leftoverOldProcessCount: 0,
      leftoverOldDirCount: 0,
      truncatedArchiveRejected: true,
      lockedFileRollbackClean: true,
      beforeAppInode: 101,
      afterAppInode: 101,
    },
    liveBrowserScreen: {
      mocked: false,
      wsStatus: 101,
      originNullBlocked: false,
      firstFramePixels: frame,
      clickAck: true,
      cleanClose: true,
      zombieChromeCount: 0,
    },
    taskLifecycleRecovery: {
      mocked: false,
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
      mocked: false,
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
    },
  };

  const passReport = evaluateBetaGate(validJourneys, BETA_GOLDEN_JOURNEYS, {
    singleMachineMatrix: validSingleMachine,
    requireSingleMachine: true,
  });
  assert.equal(passReport.decision, 'GO');
  assert.match(formatBetaGateMarkdown(passReport), /## Single-Machine 4-Matrix Gate/);

  const dir = mkdtempSync(join(tmpdir(), 'beta-single-machine-'));
  try {
    const cli = join(REPO_ROOT, 'scripts/testing/beta-golden-journeys.mjs');
    const rcPath = join(dir, 'rc.json');
    writeFileSync(rcPath, JSON.stringify({ journeys: validJourneys }, null, 2));
    const failCli = spawnSync(
      process.execPath,
      [cli, 'verify', '--input', rcPath, '--require-single-machine'],
      { encoding: 'utf8' },
    );
    assert.equal(failCli.status, 1);

    writeFileSync(
      rcPath,
      JSON.stringify({ journeys: validJourneys, singleMachineMatrix: validSingleMachine }, null, 2),
    );
    const passCli = spawnSync(
      process.execPath,
      [cli, 'verify', '--input', rcPath, '--require-single-machine'],
      { encoding: 'utf8' },
    );
    assert.equal(passCli.status, 0);
    assert.match(passCli.stdout, /Single-Machine 4-Matrix Gate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
