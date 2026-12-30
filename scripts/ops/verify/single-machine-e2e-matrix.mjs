#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SINGLE_MACHINE_MATRIX_IDS = Object.freeze([
  'updater-sidecar-parity',
  'live-browser-screen',
  'task-lifecycle-recovery',
  'three-tier-account-matrix',
]);

const REQUIRED_LIFECYCLE_PHASES = Object.freeze([
  'dispatch',
  'mid_flight_steer',
  'ask_user_approval',
  'restart_recovery',
  'promote_and_handoff',
  'archive_readonly',
  'unarchive_resume',
]);

const MINIMAX_CN_BASE_URL = 'https://api.minimaxi.com/anthropic';
const MINIMAX_GLOBAL_BASE_URL = 'https://api.minimax.io/anthropic';

export const SINGLE_MACHINE_REFERENCED_SCRIPTS = Object.freeze([
  'scripts/release/verify-windows-update-smoke.mjs',
  'scripts/testing/beta-golden-journeys.mjs',
  'scripts/ops/verify/single-machine-e2e-matrix.mjs',
]);

export function evaluateUpdaterSidecarParity(evidence = null) {
  const failures = [];
  if (!evidence || typeof evidence !== 'object') {
    return {
      id: 'updater-sidecar-parity',
      ok: false,
      failures: ['missing updater-sidecar-parity evidence'],
    };
  }
  if (evidence.mocked === true) failures.push('mocked evidence is forbidden (zero mocks required)');
  const platform = String(evidence.platform ?? '');
  if (platform !== 'darwin' && platform !== 'win32') {
    failures.push(`platform must be darwin or win32, got ${platform || 'empty'}`);
  }
  const appVersion = String(evidence.appVersion ?? '').trim();
  if (!appVersion) failures.push('appVersion is required');
  if (String(evidence.serverVersion ?? '').trim() !== appVersion) {
    failures.push(`serverVersion (${evidence.serverVersion}) !== appVersion (${appVersion})`);
  }
  if (String(evidence.runnerVersion ?? '').trim() !== appVersion) {
    failures.push(`runnerVersion (${evidence.runnerVersion}) !== appVersion (${appVersion})`);
  }
  if (evidence.leftoverOldProcessCount !== 0) {
    failures.push(`leftoverOldProcessCount must be 0, got ${evidence.leftoverOldProcessCount}`);
  }
  if (evidence.leftoverOldDirCount !== 0) {
    failures.push(`leftoverOldDirCount must be 0, got ${evidence.leftoverOldDirCount}`);
  }
  if (evidence.truncatedArchiveRejected !== true) {
    failures.push('truncatedArchiveRejected must be true');
  }
  if (evidence.lockedFileRollbackClean !== true) {
    failures.push('lockedFileRollbackClean must be true');
  }
  if (platform === 'darwin') {
    if (
      evidence.beforeAppInode === undefined ||
      evidence.beforeAppInode === null ||
      evidence.beforeAppInode !== evidence.afterAppInode
    ) {
      failures.push(
        `macOS .app inode must be preserved (${evidence.beforeAppInode} !== ${evidence.afterAppInode})`,
      );
    }
  }
  return { id: 'updater-sidecar-parity', ok: failures.length === 0, failures };
}

export function analyzeFrameNonWhite(
  pixels,
  { channels = 4, minVariance = 12, minEntropyBits = 1.0, maxWhitePixelRatio = 0.98 } = {},
) {
  const reasons = [];
  if (
    !pixels ||
    typeof pixels.length !== 'number' ||
    pixels.length < channels ||
    pixels.length % channels !== 0
  ) {
    return {
      ok: false,
      pixelCount: 0,
      variance: 0,
      entropyBits: 0,
      whiteRatio: 1,
      reasons: ['empty or malformed pixel buffer'],
    };
  }
  const pixelCount = pixels.length / channels;
  const hist = new Uint32Array(256);
  let sum = 0;
  let sumSq = 0;
  let whiteCount = 0;
  for (let i = 0; i < pixels.length; i += channels) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    const bin = Math.max(0, Math.min(255, luma));
    hist[bin] += 1;
    sum += bin;
    sumSq += bin * bin;
    if (r >= 250 && g >= 250 && b >= 250) whiteCount += 1;
  }
  const mean = sum / pixelCount;
  const variance = Math.max(0, sumSq / pixelCount - mean * mean);
  let entropyBits = 0;
  for (let b = 0; b < 256; b += 1) {
    const count = hist[b];
    if (count === 0) continue;
    const p = count / pixelCount;
    entropyBits -= p * Math.log2(p);
  }
  const whiteRatio = whiteCount / pixelCount;
  if (whiteRatio >= maxWhitePixelRatio) {
    reasons.push(`white-screen detected (whiteRatio=${whiteRatio.toFixed(3)})`);
  }
  if (variance < minVariance) {
    reasons.push(`low luminance variance (${variance.toFixed(2)} < ${minVariance})`);
  }
  if (entropyBits < minEntropyBits) {
    reasons.push(`low frame entropy (${entropyBits.toFixed(2)} < ${minEntropyBits})`);
  }
  return {
    ok: reasons.length === 0,
    pixelCount,
    variance,
    entropyBits,
    whiteRatio,
    reasons,
  };
}

export function evaluateBrowserScreenE2e(evidence = null) {
  const failures = [];
  if (!evidence || typeof evidence !== 'object') {
    return {
      id: 'live-browser-screen',
      ok: false,
      failures: ['missing live-browser-screen evidence'],
    };
  }
  if (evidence.mocked === true) failures.push('mocked evidence is forbidden (zero mocks required)');
  if (evidence.wsStatus !== 101) {
    failures.push(`wsStatus must be 101, got ${evidence.wsStatus}`);
  }
  if (evidence.originNullBlocked === true) {
    failures.push('Origin: null was blocked (403/1006 regression)');
  }
  const frame = analyzeFrameNonWhite(evidence.firstFramePixels);
  if (!frame.ok) {
    failures.push(`firstFrame failed non-white check: ${frame.reasons.join('; ')}`);
  }
  if (evidence.clickAck !== true) failures.push('clickAck must be true');
  if (evidence.cleanClose !== true) failures.push('cleanClose must be true');
  if (evidence.zombieChromeCount !== 0) {
    failures.push(`zombieChromeCount must be 0, got ${evidence.zombieChromeCount}`);
  }
  return { id: 'live-browser-screen', ok: failures.length === 0, failures, frame };
}

export function evaluateTaskLifecycleRecovery(evidence = null) {
  const failures = [];
  if (!evidence || typeof evidence !== 'object') {
    return {
      id: 'task-lifecycle-recovery',
      ok: false,
      failures: ['missing task-lifecycle-recovery evidence'],
    };
  }
  if (evidence.mocked === true) failures.push('mocked evidence is forbidden (zero mocks required)');
  const phases = Array.isArray(evidence.completedPhases) ? evidence.completedPhases : [];
  let cursor = -1;
  for (const required of REQUIRED_LIFECYCLE_PHASES) {
    const idx = phases.indexOf(required);
    if (idx < 0) {
      failures.push(`missing phase: ${required}`);
    } else if (idx < cursor) {
      failures.push(`phase out of order: ${required}`);
    } else {
      cursor = idx;
    }
  }
  if (evidence.steerVerbatimPreserved !== true)
    failures.push('steerVerbatimPreserved must be true');
  if (evidence.steerAttachmentPreserved !== true)
    failures.push('steerAttachmentPreserved must be true');
  if (evidence.sourceTodoIdPreserved !== true) failures.push('sourceTodoIdPreserved must be true');
  if (evidence.archiveRejectedWrite !== true) failures.push('archiveRejectedWrite must be true');
  if (evidence.resumedAfterUnarchive !== true) failures.push('resumedAfterUnarchive must be true');
  return { id: 'task-lifecycle-recovery', ok: failures.length === 0, failures };
}

export function evaluateThreeTierAccountMatrix(evidence = null) {
  const failures = [];
  if (!evidence || typeof evidence !== 'object') {
    return {
      id: 'three-tier-account-matrix',
      ok: false,
      failures: ['missing three-tier-account-matrix evidence'],
    };
  }
  if (evidence.mocked === true) failures.push('mocked evidence is forbidden (zero mocks required)');
  const sub = evidence.subscriptionCli ?? {};
  if (!String(sub.provider ?? '').trim()) failures.push('subscriptionCli.provider is required');
  if (!String(sub.model ?? '').trim()) failures.push('subscriptionCli.model is required');
  if (sub.authenticated !== true) failures.push('subscriptionCli.authenticated must be true');
  if (sub.realResponseOk !== true) failures.push('subscriptionCli.realResponseOk must be true');

  const api = evidence.apiKey ?? {};
  if (api.provider !== 'minimax-cn')
    failures.push(`apiKey.provider must be minimax-cn, got ${api.provider}`);
  if (api.baseUrl !== MINIMAX_CN_BASE_URL) {
    failures.push(`apiKey.baseUrl must be ${MINIMAX_CN_BASE_URL}, got ${api.baseUrl}`);
  }
  if (api.presetLabel !== 'MiniMax CN') failures.push('apiKey.presetLabel must be MiniMax CN');
  if (api.globalPresetBaseUrl !== MINIMAX_GLOBAL_BASE_URL) {
    failures.push(`apiKey.globalPresetBaseUrl must be ${MINIMAX_GLOBAL_BASE_URL}`);
  }
  if (api.globalPresetLabel !== 'MiniMax')
    failures.push('apiKey.globalPresetLabel must be MiniMax');
  if (api.presetModelsAvailable !== true)
    failures.push('apiKey.presetModelsAvailable must be true');
  if (api.keyEditOk !== true) failures.push('apiKey.keyEditOk must be true');
  if (api.keyDeleteOk !== true) failures.push('apiKey.keyDeleteOk must be true');

  const combined = evidence.combined ?? {};
  if (combined.subscriptionReady !== true) failures.push('combined.subscriptionReady must be true');
  if (combined.apiKeyReady !== true) failures.push('combined.apiKeyReady must be true');
  if (combined.configCollisionCount !== 0) {
    failures.push(`combined.configCollisionCount must be 0, got ${combined.configCollisionCount}`);
  }
  if (combined.authCollisionCount !== 0) {
    failures.push(`combined.authCollisionCount must be 0, got ${combined.authCollisionCount}`);
  }
  if (evidence.localModelsDeferred !== true) failures.push('localModelsDeferred must be true');

  const quota = evidence.quotaSync ?? {};
  if (quota.pendingObserved !== true) failures.push('quotaSync.pendingObserved must be true');
  if (quota.http429PreservesLimited !== true)
    failures.push('quotaSync.http429PreservesLimited must be true');
  if (quota.thrownErrorMapsToProbeFailed !== true) {
    failures.push('quotaSync.thrownErrorMapsToProbeFailed must be true');
  }

  const names = Array.isArray(evidence.visibleModelNames) ? evidence.visibleModelNames : [];
  if (names.length === 0) failures.push('visibleModelNames must be non-empty');
  const seen = new Set();
  for (const name of names) {
    const key = String(name ?? '').trim();
    if (!key) {
      failures.push('empty visible model name');
      continue;
    }
    if (seen.has(key)) failures.push(`duplicate visible model name: ${key}`);
    seen.add(key);
  }
  return { id: 'three-tier-account-matrix', ok: failures.length === 0, failures };
}

export function verifyRepoPresetLabelsAndEndpoints(
  repoRoot = resolve(import.meta.dirname, '../../..'),
) {
  const failures = [];
  const labelsPath = join(repoRoot, 'packages/shared/src/models/provider-preset-labels.ts');
  const metaPath = join(repoRoot, 'packages/shared/src/models/provider-preset-meta.ts');
  if (!existsSync(labelsPath)) {
    failures.push('missing packages/shared/src/models/provider-preset-labels.ts');
  } else {
    const labelsText = readFileSync(labelsPath, 'utf8');
    if (!labelsText.includes("'minimax-cn': 'MiniMax CN'")) {
      failures.push("missing 'minimax-cn': 'MiniMax CN' label");
    }
    if (
      !labelsText.includes("minimax: 'MiniMax'") &&
      !labelsText.includes("'minimax': 'MiniMax'")
    ) {
      failures.push("missing minimax: 'MiniMax' label");
    }
    const seenLabels = new Map();
    for (const match of labelsText.matchAll(
      /(?:^|[{,])\s*(?:'([^']+)'|([a-zA-Z0-9_-]+))\s*:\s*'([^']+)'/gm,
    )) {
      const id = match[1] ?? match[2];
      const label = match[3];
      const prev = seenLabels.get(label);
      if (prev) {
        failures.push(`duplicate preset label "${label}" for ${prev} and ${id}`);
      } else {
        seenLabels.set(label, id);
      }
    }
  }
  if (!existsSync(metaPath)) {
    failures.push('missing packages/shared/src/models/provider-preset-meta.ts');
  } else {
    const metaText = readFileSync(metaPath, 'utf8');
    const metaUrls = new Set([...metaText.matchAll(/'(https:\/\/[^']+)'/g)].map((m) => m[1]));
    if (!metaUrls.has(MINIMAX_CN_BASE_URL)) failures.push(`missing ${MINIMAX_CN_BASE_URL}`);
    if (!metaUrls.has(MINIMAX_GLOBAL_BASE_URL)) failures.push(`missing ${MINIMAX_GLOBAL_BASE_URL}`);
  }
  return { ok: failures.length === 0, failures };
}

export function verifyRepoMatrixContracts(repoRoot = resolve(import.meta.dirname, '../../..')) {
  const repoPresets = verifyRepoPresetLabelsAndEndpoints(repoRoot);
  const missingScripts = SINGLE_MACHINE_REFERENCED_SCRIPTS.filter(
    (rel) => !existsSync(join(repoRoot, rel)),
  );
  const failures = [
    ...repoPresets.failures,
    ...missingScripts.map((rel) => `missing referenced script: ${rel}`),
  ];
  return { ok: failures.length === 0, repoPresets, missingScripts, failures };
}

export function buildSingleMachineMatrixTemplate() {
  return {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    updaterSidecarParity: {
      mocked: false,
      platform: '',
      appVersion: '',
      serverVersion: '',
      runnerVersion: '',
      leftoverOldProcessCount: -1,
      leftoverOldDirCount: -1,
      truncatedArchiveRejected: false,
      lockedFileRollbackClean: false,
      beforeAppInode: null,
      afterAppInode: null,
    },
    liveBrowserScreen: {
      mocked: false,
      wsStatus: 0,
      originNullBlocked: true,
      firstFramePixels: [],
      clickAck: false,
      cleanClose: false,
      zombieChromeCount: -1,
    },
    taskLifecycleRecovery: {
      mocked: false,
      completedPhases: [],
      steerVerbatimPreserved: false,
      steerAttachmentPreserved: false,
      sourceTodoIdPreserved: false,
      archiveRejectedWrite: false,
      resumedAfterUnarchive: false,
    },
    threeTierAccountMatrix: {
      mocked: false,
      subscriptionCli: { provider: '', model: '', authenticated: false, realResponseOk: false },
      apiKey: {
        provider: 'minimax-cn',
        baseUrl: MINIMAX_CN_BASE_URL,
        presetLabel: 'MiniMax CN',
        globalPresetBaseUrl: MINIMAX_GLOBAL_BASE_URL,
        globalPresetLabel: 'MiniMax',
        presetModelsAvailable: false,
        keyEditOk: false,
        keyDeleteOk: false,
      },
      combined: {
        subscriptionReady: false,
        apiKeyReady: false,
        configCollisionCount: -1,
        authCollisionCount: -1,
      },
      localModelsDeferred: true,
      quotaSync: {
        pendingObserved: false,
        http429PreservesLimited: false,
        thrownErrorMapsToProbeFailed: false,
      },
      visibleModelNames: [],
    },
  };
}

export function formatSingleMachineMatrixMarkdown(report) {
  const decision = report.ok ? 'GO' : 'NO_GO';
  const results = Array.isArray(report.results) ? report.results : [];
  const passed = results.filter((r) => r.ok).length;
  return [
    `# Single-Machine 4-Matrix Release Gate Verdict: ${decision}`,
    '',
    `- Passed: ${passed}/${results.length} (zero-mock real-stack required)`,
    '',
    '| Matrix ID | Status | Detail |',
    '| --- | --- | --- |',
    ...results.map(
      (r) => `| ${r.id} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.ok ? '' : r.failures.join('; ')} |`,
    ),
  ].join('\n');
}

export function evaluateSingleMachineMatrix(input = {}) {
  const results = [
    evaluateUpdaterSidecarParity(input.updaterSidecarParity),
    evaluateBrowserScreenE2e(input.liveBrowserScreen),
    evaluateTaskLifecycleRecovery(input.taskLifecycleRecovery),
    evaluateThreeTierAccountMatrix(input.threeTierAccountMatrix),
  ];
  const failedMatrices = results.filter((r) => !r.ok).map((r) => r.id);
  return {
    ok: failedMatrices.length === 0,
    matrices: [...SINGLE_MACHINE_MATRIX_IDS],
    failedMatrices,
    results,
  };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const repoRoot = resolve(import.meta.dirname, '../../..');
  if (args.includes('--list')) {
    const out = { matrices: [...SINGLE_MACHINE_MATRIX_IDS] };
    process.stdout.write(
      asJson ? `${JSON.stringify(out, null, 2)}\n` : `${out.matrices.join('\n')}\n`,
    );
    return;
  }
  const outIdx = args.indexOf('--out');
  const outPath =
    outIdx !== -1 && args[outIdx + 1] && !args[outIdx + 1].startsWith('-')
      ? resolve(args[outIdx + 1])
      : null;
  if (args.includes('--init-template')) {
    const payload = `${JSON.stringify(buildSingleMachineMatrixTemplate(), null, 2)}\n`;
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, payload);
    } else {
      process.stdout.write(payload);
    }
    return;
  }
  const inputIdx = args.indexOf('--input');
  if (inputIdx !== -1) {
    const inputPath = args[inputIdx + 1];
    if (!inputPath || inputPath.startsWith('-')) {
      const errOut = { ok: false, error: 'missing file path after --input' };
      process.stdout.write(
        asJson
          ? `${JSON.stringify(errOut, null, 2)}\n`
          : `[single-machine-e2e-matrix] FAIL: ${errOut.error}\n`,
      );
      process.exit(1);
    }
    const resolvedPath = resolve(inputPath);
    if (!existsSync(resolvedPath)) {
      const errOut = { ok: false, error: `input file not found: ${resolvedPath}` };
      process.stdout.write(
        asJson
          ? `${JSON.stringify(errOut, null, 2)}\n`
          : `[single-machine-e2e-matrix] FAIL: ${errOut.error}\n`,
      );
      process.exit(1);
    }
    let parsedInput;
    try {
      parsedInput = JSON.parse(readFileSync(resolvedPath, 'utf8'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const errOut = { ok: false, error: `invalid JSON input: ${message}` };
      process.stdout.write(
        asJson
          ? `${JSON.stringify(errOut, null, 2)}\n`
          : `[single-machine-e2e-matrix] FAIL: ${errOut.error}\n`,
      );
      process.exit(1);
    }
    if (!parsedInput || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
      const errOut = { ok: false, error: 'input JSON must be an object' };
      process.stdout.write(
        asJson
          ? `${JSON.stringify(errOut, null, 2)}\n`
          : `[single-machine-e2e-matrix] FAIL: ${errOut.error}\n`,
      );
      process.exit(1);
    }
    const out = evaluateSingleMachineMatrix(parsedInput);
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
    }
    process.stdout.write(
      asJson ? `${JSON.stringify(out, null, 2)}\n` : `${formatSingleMachineMatrixMarkdown(out)}\n`,
    );
    if (!out.ok) process.exit(1);
    return;
  }
  if (args.includes('--check-repo')) {
    const repoContracts = verifyRepoMatrixContracts(repoRoot);
    const out = {
      ok: repoContracts.ok,
      matrices: [...SINGLE_MACHINE_MATRIX_IDS],
      repoPresets: repoContracts.repoPresets,
      missingScripts: repoContracts.missingScripts,
    };
    process.stdout.write(
      asJson
        ? `${JSON.stringify(out, null, 2)}\n`
        : `[single-machine-e2e-matrix] repoContracts=${repoContracts.ok ? 'PASS' : 'FAIL'}\n`,
    );
    if (!out.ok) process.exit(1);
    return;
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, matrices: [...SINGLE_MACHINE_MATRIX_IDS] }, null, 2)}\n`,
  );
}

const isEntrypoint =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isEntrypoint) main();
