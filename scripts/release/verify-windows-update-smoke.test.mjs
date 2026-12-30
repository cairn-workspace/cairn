import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import * as smokeExports from './verify-windows-update-smoke.mjs';
import {
  assertBusyHostHelperBudgetSufficient,
  buildBusyHostWorkerSpec,
  buildGracefulCloseAttempts,
  buildIsolatedChildEnv,
  buildLeftoverLockSpec,
  buildTeardownTaskkillArgs,
  buildUiInvokePowerShell,
  classifyUpgradeGateOutcome,
  compareInstallToExpected,
  compareSemver,
  computeRelativeSha256Map,
  countNonEmptyLines,
  createLocalUpdateServer,
  detectCandidateVersion,
  evaluateBusyHostEvidence,
  executeSmoke,
  extractVersionFromZipName,
  extractZip,
  findUpdaterConfigPath,
  intervalsCoverFull,
  launchApp,
  locatePackagedAppRoot,
  mergeIntervals,
  parseHttpRange,
  parseSmokeArgs,
  parseWindowsProcessJson,
  prepareStampedManifestEntry,
  prepareSyntheticPreviousAppRoot,
  readLogTailSafe,
  resolveTarBinary,
  rewriteUpdaterConfigForLocalManifest,
  runOneInstallPath,
  runUiAutomationInvoke,
  setupBusyHostScenario,
  summarizeUiaOutput,
} from './verify-windows-update-smoke.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SMOKE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/release/verify-windows-update-smoke.mjs');

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cairn-update-smoke-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeAppFixture(root, versionTag) {
  mkdirSync(path.join(root, 'nsh'), { recursive: true });
  writeFileSync(path.join(root, 'Cairn.exe'), `exe-bytes-${versionTag}`);
  writeFileSync(
    path.join(root, 'nsh', 'app.json'),
    JSON.stringify({ id: 'dev.cairn.nsh', tag: versionTag }),
  );
  writeFileSync(
    path.join(root, 'nsh', 'nsh-updater.json'),
    JSON.stringify({
      url: `https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json?tag=${versionTag}`,
      channels: {
        mirror: 'https://dl.cairne.org/nsh-stable/latest.json',
        stable: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
      },
      publicKey: 'GJtbMj3uFz3J9j/QX6oLoysYMmTMWGqeAVNJDzAR+zU=',
    }),
  );
}

function copyDirContents(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const from = path.join(src, entry);
    const to = path.join(dest, entry);
    if (statSync(from).isDirectory()) copyDirContents(from, to);
    else writeFileSync(to, readFileSync(from));
  }
}

function extractJobBlock(yamlText, jobName) {
  const startRe = new RegExp(`^  ${jobName}:\\s*$`, 'm');
  const match = startRe.exec(yamlText);
  assert.ok(match, `Expected job ${jobName} in workflow`);
  const rest = yamlText.slice(match.index + match[0].length);
  const nextJob = /^ {2}[a-zA-Z0-9_-]+:\s*$/m.exec(rest);
  return nextJob ? rest.slice(0, nextJob.index) : rest;
}

test('rewriteUpdaterConfigForLocalManifest redirects every updater URL to loopback and preserves publicKey', () => {
  const baseConfig = {
    url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
    channels: {
      mirror: 'https://dl.cairne.org/nsh-stable/latest.json',
      custom: 'https://mirror.example.com/latest.json',
    },
    publicKey: 'GJtbMj3uFz3J9j/QX6oLoysYMmTMWGqeAVNJDzAR+zU=',
  };
  const next = rewriteUpdaterConfigForLocalManifest(baseConfig, 'http://127.0.0.1:49152/');
  assert.equal(next.url, 'http://127.0.0.1:49152/latest.json');
  assert.equal(next.channels.mirror, 'http://127.0.0.1:49152/latest.json');
  assert.equal(next.channels.stable, 'http://127.0.0.1:49152/latest.json');
  assert.equal(next.channels['stable-mirror'], 'http://127.0.0.1:49152/latest.json');
  assert.equal(next.channels.canary, 'http://127.0.0.1:49152/latest.json');
  assert.equal(next.publicKey, baseConfig.publicKey);
  assert.equal(next.channels.custom, 'https://mirror.example.com/latest.json');
  assert.equal(new URL(baseConfig.url).hostname, 'github.com', 'input config is not mutated');
  assert.throws(
    () => rewriteUpdaterConfigForLocalManifest(baseConfig, 'https://github.com/'),
    /non-loopback/,
  );
});

test('parseHttpRange handles full, open-ended, bounded, and invalid ranges', () => {
  assert.deepEqual(parseHttpRange(undefined, 1000), { start: 0, end: 999, partial: false });
  assert.deepEqual(parseHttpRange('bytes=0-99', 1000), { start: 0, end: 99, partial: true });
  assert.deepEqual(parseHttpRange('bytes=500-', 1000), { start: 500, end: 999, partial: true });
  assert.deepEqual(parseHttpRange('bytes=990-2000', 1000), { start: 990, end: 999, partial: true });
  assert.equal(parseHttpRange('bytes=1000-', 1000).invalid, true);
  assert.equal(parseHttpRange('items=0-1', 1000).invalid, true);
});

test('mergeIntervals and intervalsCoverFull detect complete and incomplete downloads', () => {
  assert.deepEqual(
    mergeIntervals([
      [100, 199],
      [0, 99],
      [150, 249],
      [250, 299],
    ]),
    [[0, 299]],
  );
  assert.equal(
    intervalsCoverFull(
      [
        [0, 499],
        [500, 999],
      ],
      1000,
    ),
    true,
  );
  assert.equal(
    intervalsCoverFull(
      [
        [0, 499],
        [501, 999],
      ],
      1000,
    ),
    false,
    'one missing byte must not count as full',
  );
  assert.equal(intervalsCoverFull([[10, 999]], 1000), false);
});

test('local update server serves manifest, sig and archive with Range, 206 and traversal protection', async (t) => {
  const dir = makeTempDir(t);
  const manifestDir = path.join(dir, 'manifest');
  const archiveDir = path.join(dir, 'archives');
  mkdirSync(manifestDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
  writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'signature-bytes');
  writeFileSync(path.join(dir, 'outside-secret.txt'), 'TOP_SECRET');
  const archiveBytes = Buffer.alloc(2048, 7);
  const archivePath = path.join(archiveDir, 'Cairn-0.2.0-windows-x86_64.zip');
  writeFileSync(archivePath, archiveBytes);

  const server = await createLocalUpdateServer({ manifestDir, archivePath });
  t.after(() => server.close());
  try {
    const full = await fetch(`${server.baseUrl}/Cairn-0.2.0-windows-x86_64.zip`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), archiveBytes);
    assert.equal(server.archiveServedFully(), true);

    const partial = await fetch(`${server.baseUrl}/Cairn-0.2.0-windows-x86_64.zip`, {
      headers: { Range: 'bytes=100-199' },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 100-199/2048');
    assert.equal(Buffer.from(await partial.arrayBuffer()).length, 100);

    const badRange = await fetch(`${server.baseUrl}/Cairn-0.2.0-windows-x86_64.zip`, {
      headers: { Range: 'bytes=99999-' },
    });
    assert.equal(badRange.status, 416);

    const manifest = await fetch(`${server.baseUrl}/latest.json`);
    assert.equal(manifest.status, 200);
    assert.equal((await manifest.json()).version, '0.2.0');
    const sig = await fetch(`${server.baseUrl}/latest.json.sig`);
    assert.equal(await sig.text(), 'signature-bytes');

    const traversal = await fetch(`${server.baseUrl}/%2e%2e/outside-secret.txt`);
    assert.ok([400, 404].includes(traversal.status), `traversal returned ${traversal.status}`);
    const notFound = await fetch(`${server.baseUrl}/does-not-exist.zip`);
    assert.equal(notFound.status, 404);
  } finally {
    await server.close();
  }
});

test('graceful close builders never pass /F and reject unsafe pids', () => {
  const steps = buildGracefulCloseAttempts(4242);
  assert.equal(steps.length, 2);
  for (const step of steps) {
    assert.equal(step.args.includes('/F'), false, `${step.kind} must not pass /F`);
    assert.equal(step.args.includes('/T'), false, `${step.kind} must not pass /T`);
    assert.equal(/Stop-Process|taskkill\s+\/F/i.test(step.args.join(' ')), false);
  }
  assert.deepEqual(steps[1].args, ['/PID', '4242']);
  assert.throws(() => buildGracefulCloseAttempts(-1), /Invalid process id/);
  assert.throws(() => buildGracefulCloseAttempts(12.5), /Invalid process id/);
  assert.throws(() => buildTeardownTaskkillArgs('1; calc'), /Invalid process id/);
  assert.deepEqual(buildTeardownTaskkillArgs(99), ['/T', '/F', '/PID', '99']);

  const source = readFileSync(SMOKE_SCRIPT_PATH, 'utf8');
  assert.equal(/Stop-Process/i.test(source), false, 'smoke script must never use Stop-Process');
});

test('parseWindowsProcessJson handles single object, array, and empty output', () => {
  assert.deepEqual(parseWindowsProcessJson(''), []);
  assert.deepEqual(
    parseWindowsProcessJson('{"ProcessId":12,"ExecutablePath":"C:\\\\App\\\\Cairn.exe"}'),
    [{ pid: 12, exePath: 'C:\\App\\Cairn.exe' }],
  );
  assert.equal(
    parseWindowsProcessJson(
      '[{"ProcessId":1,"ExecutablePath":"a"},{"ProcessId":2,"ExecutablePath":"b"}]',
    ).length,
    2,
  );
});

test('buildIsolatedChildEnv keeps APPDATA, LOCALAPPDATA and data dir inside workDir', (t) => {
  const dir = makeTempDir(t);
  const env = buildIsolatedChildEnv(dir, { PATH: '/usr/bin', APPDATA: 'C:\\Users\\Real' });
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'CAIRN_DESKTOP_DATA_DIR']) {
    const value = env[key];
    assert.ok(value.startsWith(path.resolve(dir)), `${key} should be inside workDir, got ${value}`);
    assert.ok(existsSync(value), `${key} directory should be created`);
  }
  assert.equal(env.PATH, '/usr/bin');
});

test('locatePackagedAppRoot and findUpdaterConfigPath find nested layout and report useful errors', (t) => {
  const dir = makeTempDir(t);
  const appRoot = path.join(dir, 'nested', 'Cairn');
  writeAppFixture(appRoot, 'old');
  assert.equal(locatePackagedAppRoot(path.join(dir, 'nested')), appRoot);
  assert.equal(findUpdaterConfigPath(appRoot), path.join(appRoot, 'nsh', 'nsh-updater.json'));
  mkdirSync(path.join(appRoot, 'nsh', 'assets'), { recursive: true });
  writeFileSync(
    path.join(appRoot, 'nsh', 'assets', 'nsh-updater.json'),
    '{"version":"0.1.9803","url":"https://example.invalid"}',
  );
  assert.equal(
    findUpdaterConfigPath(appRoot),
    path.join(appRoot, 'nsh', 'assets', 'nsh-updater.json'),
    'shipped NSH layout nsh/assets/nsh-updater.json takes precedence',
  );
  assert.throws(() => findUpdaterConfigPath(dir), /nsh-updater\.json not found/);
  assert.throws(
    () => locatePackagedAppRoot(path.join(dir, 'empty-nowhere')),
    /Could not find Cairn\.exe/,
  );
});

test('hash comparison passes on exact candidate copy and fails when swap leaves old files behind', (t) => {
  const dir = makeTempDir(t);
  const expectedRoot = path.join(dir, 'expected');
  const installRoot = path.join(dir, 'install');
  writeAppFixture(expectedRoot, 'new');
  writeAppFixture(installRoot, 'old');

  const expectedHashes = computeRelativeSha256Map(expectedRoot);
  const before = compareInstallToExpected(installRoot, expectedHashes);
  assert.equal(before.ok, false);
  assert.ok(before.mismatched.includes('Cairn.exe'));
  assert.ok(before.mismatched.includes('nsh/nsh-updater.json'));

  copyDirContents(expectedRoot, installRoot);
  const after = compareInstallToExpected(installRoot, expectedHashes);
  assert.equal(after.ok, true);
});

test('parseSmokeArgs enforces explicit skip reasons and required inputs', () => {
  const base = ['--candidate-zip', '/tmp/c.zip', '--key-file', '/tmp/k', '--work-dir', '/tmp/w'];
  assert.equal(parseSmokeArgs([...base, '--previous-zip', '/tmp/p.zip']).mode, 'both');
  assert.throws(() => parseSmokeArgs(base), /--previous-zip is required/);
  assert.throws(
    () => parseSmokeArgs([...base, '--mode', 'candidate-only', '--skip-reason', '   ']),
    /non-empty --skip-reason/,
  );
  const ok = parseSmokeArgs([
    ...base,
    '--mode',
    'candidate-only',
    '--skip-reason',
    'Published N-1 equals candidate build version 0.2.0',
  ]);
  assert.match(ok.skipReason, /0\.2\.0/);
});

function makeRunOnePathHarness(t) {
  const dir = makeTempDir(t);
  const oldSrc = path.join(dir, 'old-src');
  const newSrc = path.join(dir, 'new-src');
  writeAppFixture(oldSrc, 'old');
  writeAppFixture(newSrc, 'new');
  const expectedHashes = computeRelativeSha256Map(newSrc);

  const gracefulCalls = [];
  const deps = {
    extractZip: (_zip, destDir) => copyDirContents(oldSrc, destDir),
    findStagedDirsNear: () => ['/tmp/.nsh-updater-staged-1-1-test'],
    launchApp: () => ({ pid: 4242, exePath: path.join(dir, 'Cairn.exe') }),
    isPidAlive: () => true,
    sleep: async () => {},
    findProcessesUnder: () => [{ pid: 4242, exePath: 'Cairn.exe' }],
    gracefulCloseProcesses: async (pids, opts) => {
      gracefulCalls.push({ pids, timeoutMs: opts.timeoutMs });
      return { allExited: true, remainingPids: [], attempts: ['close-main-window'] };
    },
    runUiAutomationInvoke: () => 'INVOKED|sidebar-update-btn|Restart',
  };
  return { dir, oldSrc, newSrc, expectedHashes, deps, gracefulCalls };
}

test('negative control: quit-to-install FAILS the gate when exit is clean but files were never swapped (os error 5 class)', async (t) => {
  const h = makeRunOnePathHarness(t);
  const opts = {
    previousZip: path.join(h.dir, 'prev.zip'),
    workDir: path.join(h.dir, 'work'),
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'quit-to-install',
    action: 'quit',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    deps: h.deps,
  });
  assert.equal(result.passed, false);
  assert.match(result.failureReason, /Swap did not install candidate files/);
  const swapCheck = result.checks.find(
    (c) => c.name === 'on-disk-files-match-candidate-after-quit',
  );
  assert.equal(swapCheck.ok, false);
  assert.ok(swapCheck.mismatched.includes('nsh/nsh-updater.json'));
});

test('quit-to-install passes when graceful exit swaps all files to candidate', async (t) => {
  const h = makeRunOnePathHarness(t);
  let closeCalls = 0;
  h.deps.gracefulCloseProcesses = async () => {
    closeCalls += 1;
    if (closeCalls === 1) {
      const installDir = path.join(h.dir, 'work', 'quit-to-install', 'extract');
      copyDirContents(h.newSrc, installDir);
    }
    return { allExited: true, remainingPids: [], attempts: ['close-main-window'] };
  };
  const opts = {
    previousZip: path.join(h.dir, 'prev.zip'),
    workDir: path.join(h.dir, 'work'),
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'quit-to-install',
    action: 'quit',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    deps: h.deps,
  });
  assert.equal(result.passed, true, JSON.stringify(result));
});

test('executeSmoke fails overall when either update path fails and refuses silent candidate-only skips', async (t) => {
  const dir = makeTempDir(t);
  const archiveFile = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
  writeFileSync(archiveFile, Buffer.from('candidate-archive'));
  writeFileSync(path.join(dir, 'key'), 'secret-key');

  const fakeDeps = {
    extractZip: (_zip, destDir) => {
      const root = path.join(destDir, 'app');
      writeAppFixture(root, 'new');
    },
    buildUpdateManifest: ({ manifestDir }) => {
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
      writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
    },
    cleanupProcesses: async () => {},
    runOneInstallPath: async ({ label }) =>
      label === 'quit-to-install'
        ? { passed: true, label, checks: [], failureReason: null }
        : {
            passed: false,
            label,
            checks: [],
            failureReason: 'simulated os error 5 during installAndRestart',
          },
  };

  const failSummary = await executeSmoke(
    [
      '--candidate-zip',
      archiveFile,
      '--previous-zip',
      archiveFile,
      '--key-file',
      path.join(dir, 'key'),
      '--work-dir',
      path.join(dir, 'w1'),
    ],
    fakeDeps,
  );
  assert.equal(failSummary.passed, false);
  assert.equal(failSummary.toVersion, '0.2.0');
  assert.match(failSummary.failureReason, /manual-restart: simulated os error 5/);
  assert.equal(
    JSON.parse(readFileSync(path.join(dir, 'w1', 'summary.json'), 'utf8')).passed,
    false,
  );

  await assert.rejects(
    executeSmoke(
      [
        '--candidate-zip',
        archiveFile,
        '--key-file',
        path.join(dir, 'key'),
        '--work-dir',
        path.join(dir, 'w2'),
        '--mode',
        'candidate-only',
      ],
      fakeDeps,
    ),
    /non-empty --skip-reason/,
  );
});

test('UIAutomation PowerShell script embeds timeout loop and legacy fallback', () => {
  const ps = buildUiInvokePowerShell();
  assert.match(ps, /UIAutomationClient/);
  assert.match(ps, /InvokePattern/);
  assert.match(ps, /LegacyIAccessiblePattern/);
  assert.match(ps, /UIA_NOT_FOUND/);
  assert.doesNotMatch(ps, /SetCursorPos|mouse_event/);
  assert.match(ps, /\$cfg\.automationIds/);
  assert.match(ps, /\$cfg\.progressAutomationIds/);
  assert.match(ps, /IsEnabled/);
  assert.match(ps, /PROGRESS\|/);
  assert.match(ps, /UTF8/);
});

test('runUiAutomationInvoke passes update and onboarding progression IDs in config JSON', (t) => {
  const dir = makeTempDir(t);
  const runner = (_cmd, _args, opts) => {
    const cfg = JSON.parse(readFileSync(opts.env.CAIRN_UIA_CONFIG, 'utf8'));
    assert.ok(cfg.automationIds.includes('sidebar-update-btn'));
    assert.ok(cfg.automationIds.includes('onboarding-update-now'));
    assert.deepEqual(cfg.progressAutomationIds, ['pairing-this-computer-btn', 'onboard-next-btn']);
    assert.equal(cfg.processId, 4321);
    return { stdout: 'INVOKED|sidebar-update-btn|update' };
  };
  const out = runUiAutomationInvoke({
    processId: 4321,
    workDir: dir,
    platform: 'win32',
    runner,
  });
  assert.match(out, /^INVOKED\|sidebar-update-btn/);
});

test('prepareSyntheticPreviousAppRoot lowers version across updater and app manifests and readLogTailSafe slices tail', (t) => {
  const dir = makeTempDir(t);
  const candidate = path.join(dir, 'candidate');
  writeAppFixture(candidate, 'new');
  const appManifestFile = path.join(candidate, 'nsh', 'app.json');
  const origAppManifest = JSON.parse(readFileSync(appManifestFile, 'utf8'));
  origAppManifest.version = '0.1.10111';
  writeFileSync(appManifestFile, JSON.stringify(origAppManifest));
  const cfgFile = path.join(candidate, 'nsh', 'nsh-updater.json');
  const origVersion = JSON.parse(readFileSync(cfgFile, 'utf8')).version;
  const target = path.join(dir, 'synthetic');
  prepareSyntheticPreviousAppRoot(candidate, target, '0.0.1');
  const stampedUpdater = JSON.parse(
    readFileSync(path.join(target, 'nsh', 'nsh-updater.json'), 'utf8'),
  );
  assert.equal(stampedUpdater.version, '0.0.1');
  assert.ok(String(stampedUpdater.url).includes('tag=new'), 'updater url must be preserved');
  const stampedApp = JSON.parse(readFileSync(path.join(target, 'nsh', 'app.json'), 'utf8'));
  assert.equal(stampedApp.version, '0.0.1', 'nsh/app.json version must also be lowered to 0.0.1');
  assert.equal(stampedApp.id, 'dev.cairn.nsh');
  assert.equal(stampedApp.tag, 'new');
  assert.equal(JSON.parse(readFileSync(cfgFile, 'utf8')).version, origVersion);
  assert.equal(
    JSON.parse(readFileSync(appManifestFile, 'utf8')).version,
    '0.1.10111',
    'source candidate manifest must not be mutated',
  );
  const logFile = path.join(dir, 'app.log');
  writeFileSync(logFile, `${'x'.repeat(100)}TAIL-ERROR: os error 5`);
  assert.ok(readLogTailSafe(logFile, 24).endsWith('TAIL-ERROR: os error 5'));
});

test('parseSmokeArgs accepts --synthetic-previous without --previous-zip and keeps default false', () => {
  const base = ['--candidate-zip', '/tmp/c.zip', '--key-file', '/tmp/k', '--work-dir', '/tmp/w'];
  assert.equal(parseSmokeArgs([...base, '--previous-zip', '/tmp/p.zip']).syntheticPrevious, false);
  assert.equal(parseSmokeArgs([...base, '--synthetic-previous']).syntheticPrevious, true);
  assert.throws(() => parseSmokeArgs(base), /--previous-zip is required/);
});

test('runOneInstallPath supports syntheticAppRoot and preserves checks + diagnostics on UIA failure', async (t) => {
  const h = makeRunOnePathHarness(t);
  const syn = path.join(h.dir, 'syn-root');
  prepareSyntheticPreviousAppRoot(h.oldSrc, syn, '0.0.1');
  let extractCalled = false;
  h.deps.extractZip = () => {
    extractCalled = true;
  };
  h.deps.launchApp = (exe, { logPath }) => {
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, 'log-line\ncannot install version as app quits: os error 5\n');
    return { pid: 4242, exePath: exe };
  };
  h.deps.runUiAutomationInvoke = () => {
    throw new Error('UIA_NOT_FOUND pairing-this-computer-btn');
  };
  h.deps.listRelatedProcesses = () => [
    { pid: 999, exeName: 'cairn-host.exe', exeUnderInstall: true },
  ];
  const opts = {
    workDir: path.join(h.dir, 'work-syn'),
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10, uiaInvokeMs: 10_000 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'manual-restart',
    action: 'manual',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    syntheticAppRoot: syn,
    deps: h.deps,
  });
  assert.equal(extractCalled, false);
  assert.equal(result.passed, false);
  assert.ok(result.checks.some((c) => c.name === 'previous-version-launched'));
  assert.ok(result.checks.some((c) => c.name === 'ui-invoke-restart-update' && c.ok === false));
  assert.match(result.appLogTail, /os error 5/);
  assert.deepEqual(result.relatedProcesses, [
    { pid: 999, exeName: 'cairn-host.exe', exeUnderInstall: true },
  ]);
});

test('executeSmoke with --ephemeral-key uses nsh keygen pair and never needs production key', async (t) => {
  const dir = makeTempDir(t);
  const archiveFile = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
  writeFileSync(archiveFile, Buffer.from('candidate-archive'));
  let seenKeyFile = null;
  let seenPublicKey = null;
  const summary = await executeSmoke(
    [
      '--candidate-zip',
      archiveFile,
      '--previous-zip',
      archiveFile,
      '--ephemeral-key',
      '--work-dir',
      path.join(dir, 'w-eph'),
      '--mode',
      'quit',
    ],
    {
      extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'app'), 'new'),
      buildUpdateManifest: ({ manifestDir, keyFile, entry }) => {
        seenKeyFile = keyFile;
        const stamped = JSON.parse(
          readFileSync(path.join(path.dirname(entry), 'nsh.json'), 'utf8'),
        );
        assert.equal(stamped.updater.publicKey, 'EPH-PUBLIC-KEY');
        assert.equal(stamped.version, '0.2.0');
        writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
        writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
      },
      runCommand: (_cmd, args) => {
        assert.equal(args[0], 'keygen');
        writeFileSync(`${args[1]}.secret`, 'eph-secret');
        writeFileSync(`${args[1]}.pub`, 'EPH-PUBLIC-KEY\n');
        return { stdout: '', stderr: '', status: 0 };
      },
      cleanupProcesses: async () => {},
      runOneInstallPath: async ({ publicKey }) => {
        seenPublicKey = publicKey;
        return { passed: true, label: 'quit-to-install', checks: [], failureReason: null };
      },
    },
  );
  assert.equal(summary.passed, true);
  assert.ok(seenKeyFile.endsWith('.secret'));
  assert.equal(seenPublicKey, 'EPH-PUBLIC-KEY');
});

test('workflow and CI wiring includes pre-publish verify-windows-upgrade, cargo test, and this test suite', () => {
  for (const [file, artifactPattern, defaultTag, channelPattern] of [
    [
      'nsh-build.yml',
      /cairn-nsh-\$\{\{[^}]*\}\}-windows-x86_64/,
      'nsh-stable',
      /\$\{\{[^}]*'stable'[^}]*\}\}/,
    ],
    ['nsh-canary.yml', /cairn-nsh-canary-windows-x86_64/, 'nsh-canary', /canary/],
  ]) {
    const text = readFileSync(path.join(REPO_ROOT, '.github/workflows', file), 'utf8');
    const release = extractJobBlock(text, 'release');
    assert.match(
      release,
      /needs:\s*\[[^\]]*\bverify-windows-upgrade\b[^\]]*\]/,
      `${file} release.needs must include verify-windows-upgrade`,
    );
    const gate = extractJobBlock(text, 'verify-windows-upgrade');
    assert.match(gate, /needs:\s*\[decide, build-windows\]/);
    assert.match(gate, /runs-on:\s*windows-latest/);
    assert.match(gate, /environment:\s*desktop-release/);
    assert.match(gate, /verify-windows-update-smoke\.mjs/);
    assert.match(gate, artifactPattern, `${file} gate should download expected windows artifact`);
    assert.ok(gate.includes(defaultTag), `${file} gate should reference default tag ${defaultTag}`);
    assert.match(gate, channelPattern, `${file} gate should use expected channel expression`);
    assert.doesNotMatch(gate, /continue-on-error:\s*true/);
    assert.doesNotMatch(
      gate,
      /--ephemeral-key/,
      `${file} release gate must use production signing key`,
    );
    assert.match(gate, /CAIRN_NSH_UPDATE_PRIVATE_KEY/);
    assert.match(gate, /--require-previous-floor/);
    assert.match(gate, /WINDOWS_SELF_UPDATE_FLOOR:\s*'0\.1\.10150'/);
    assert.match(gate, /--synthetic-previous/);
    assert.doesNotMatch(
      gate,
      /--mode\s+candidate-only/,
      `${file} release gate must never fall back to launch-only candidate-only smoke`,
    );
  }

  const ciText = readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const crossOs = extractJobBlock(ciText, 'cross-os');
  assert.match(crossOs, /cargo test --manifest-path apps\/nsh\/native\/Cargo\.toml --lib/);
  assert.doesNotMatch(
    crossOs,
    /nsh test test\/app-update\.test\.ts/,
    'pure-TS updater tests belong on Ubuntu native-client, not cold-compiling nsh test on scarce Windows runners',
  );

  const nativeClient = extractJobBlock(ciText, 'native-client');
  assert.match(nativeClient, /runs-on: ubuntu-24\.04/);
  assert.match(nativeClient, /nsh test --jobs 4 < \/dev\/null/);

  const changes = extractJobBlock(ciText, 'changes');
  assert.doesNotMatch(changes, /updater_files/);
  const nativeMatch =
    /native_client=false[\s\S]*?grep -qE '([^']+)'[\s\S]*?native_client=true/.exec(changes);
  assert.ok(nativeMatch, 'changes classifier should compute native_client from a grep -E pattern');
  const nativePattern = new RegExp(nativeMatch[1]);
  assert.equal(nativePattern.test('apps/nsh/src/lib/app-update.ts'), true);
  assert.equal(nativePattern.test('apps/nsh/src/store/app-store/ui-state.ts'), true);
  assert.equal(nativePattern.test('apps/nsh/test/app-update.test.ts'), true);

  const verifyCore = extractJobBlock(ciText, 'verify-core');
  assert.ok(verifyCore.includes('scripts/release/verify-windows-update-smoke.test.mjs'));
});

test('compareSemver and extractVersionFromZipName handle release versions precisely', () => {
  assert.equal(compareSemver('0.1.9803', '0.1.9999'), -1);
  assert.equal(compareSemver('0.1.9999', '0.1.9999'), 0);
  assert.equal(compareSemver('0.1.10021', '0.1.9999'), 1);
  assert.equal(compareSemver('0.1.9999', '0.1.9999-rc.1'), 1);
  assert.equal(compareSemver('0.1.9999-rc.1', '0.1.9999-rc.2'), -1);
  assert.equal(compareSemver('not-semver', '0.1.1'), null);
  assert.equal(extractVersionFromZipName('Cairn-0.1.9803-windows-x86_64.zip'), '0.1.9803');
  assert.equal(
    extractVersionFromZipName('Cairn-0.1.9999-rc.1-windows-x86_64.zip'),
    '0.1.9999-rc.1',
  );
  assert.equal(extractVersionFromZipName('other.zip'), '');
});

test('classifyUpgradeGateOutcome never masks candidate regressions or unverified baselines', () => {
  assert.equal(
    classifyUpgradeGateOutcome({
      realPassed: true,
      syntheticPassed: false,
      previousVersion: '0.1.9803',
      requirePreviousFloor: '0.1.9999',
    }).code,
    'real-upgrade-passed',
  );
  assert.equal(
    classifyUpgradeGateOutcome({
      realPassed: false,
      syntheticPassed: false,
      previousVersion: '0.1.9803',
      requirePreviousFloor: '0.1.9999',
    }).action,
    'fail',
  );
  assert.equal(
    classifyUpgradeGateOutcome({
      realPassed: false,
      syntheticPassed: false,
      previousVersion: '0.1.9803',
      requirePreviousFloor: '0.1.9999',
    }).code,
    'candidate-self-update-failed',
  );
  assert.equal(
    classifyUpgradeGateOutcome({
      realPassed: false,
      syntheticPassed: true,
      previousVersion: '0.1.9803',
      requirePreviousFloor: '',
    }).code,
    'previous-upgrade-failed',
  );
  assert.equal(
    classifyUpgradeGateOutcome({
      realPassed: false,
      syntheticPassed: true,
      previousVersion: '',
      requirePreviousFloor: '0.1.9999',
    }).code,
    'previous-version-unknown',
  );
  const postFloor = classifyUpgradeGateOutcome({
    realPassed: false,
    syntheticPassed: true,
    previousVersion: '0.1.10021',
    requirePreviousFloor: '0.1.9999',
  });
  assert.equal(postFloor.action, 'fail');
  assert.equal(postFloor.code, 'post-floor-previous-failed');
  const preFloor = classifyUpgradeGateOutcome({
    realPassed: false,
    syntheticPassed: true,
    previousVersion: '0.1.9803',
    requirePreviousFloor: '0.1.9999',
  });
  assert.equal(preFloor.action, 'pass');
  assert.equal(preFloor.code, 'known-pre-floor-previous');
  assert.ok(preFloor.warning?.includes('0.1.9999'));
});

test('parseSmokeArgs and summarizeUiaOutput validate floor flags and CRLF UIA logs', () => {
  const base = ['--candidate-zip', '/tmp/c.zip', '--key-file', '/tmp/k', '--work-dir', '/tmp/w'];
  const def = parseSmokeArgs([...base, '--previous-zip', '/tmp/p.zip']);
  assert.equal(def.requirePreviousFloor, '');
  assert.equal(def.previousVersion, '');
  const withFloor = parseSmokeArgs([
    ...base,
    '--previous-zip',
    '/tmp/p.zip',
    '--previous-version',
    '0.1.9803',
    '--require-previous-floor',
    '0.1.9999',
  ]);
  assert.equal(withFloor.previousVersion, '0.1.9803');
  assert.equal(withFloor.requirePreviousFloor, '0.1.9999');
  assert.throws(
    () =>
      parseSmokeArgs([...base, '--previous-zip', '/tmp/p.zip', '--require-previous-floor', 'abc']),
    /Invalid --require-previous-floor semver/,
  );
  assert.throws(
    () => parseSmokeArgs([...base, '--synthetic-previous', '--require-previous-floor', '0.1.9999']),
    /applies to real --previous-zip/,
  );

  const uia = summarizeUiaOutput(
    'PROGRESS|pairing-this-computer-btn\r\nPROGRESS|onboard-next-btn\r\nINVOKED|sidebar-update-btn|Button\r\n',
  );
  assert.equal(uia.detail, 'INVOKED|sidebar-update-btn|Button');
  assert.deepEqual(uia.progressSteps, [
    'PROGRESS|pairing-this-computer-btn',
    'PROGRESS|onboard-next-btn',
  ]);
});

test('executeSmoke floor policy runs positive control only on real failure and fails closed', async (t) => {
  const dir = makeTempDir(t);
  const archiveFile = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
  writeFileSync(archiveFile, Buffer.from('candidate-archive'));
  writeFileSync(path.join(dir, 'key'), 'secret-key');

  const makeDeps = ({ realPasses, positiveControlPasses }) => {
    const calls = [];
    return {
      calls,
      deps: {
        extractZip: (_zip, destDir) => {
          writeAppFixture(path.join(destDir, 'app'), 'new');
        },
        buildUpdateManifest: ({ manifestDir }) => {
          mkdirSync(manifestDir, { recursive: true });
          writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
          writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
        },
        cleanupProcesses: async () => {},
        runOneInstallPath: async ({ label, syntheticAppRoot, opts }) => {
          const isPositive = Boolean(syntheticAppRoot);
          calls.push({ label, isPositive, workDir: opts.workDir });
          const ok = isPositive ? positiveControlPasses : realPasses;
          return { passed: ok, label, checks: [], failureReason: ok ? null : 'simulated lock' };
        },
      },
    };
  };

  const common = [
    '--candidate-zip',
    archiveFile,
    '--previous-zip',
    path.join(dir, 'Cairn-0.1.9803-windows-x86_64.zip'),
    '--key-file',
    path.join(dir, 'key'),
  ];

  // 1. Pre-floor N-1 fails + candidate positive control passes -> pass with explicit policy & audit trail.
  const a = makeDeps({ realPasses: false, positiveControlPasses: true });
  const sumA = await executeSmoke(
    [
      ...common,
      '--previous-version',
      '0.1.9803',
      '--require-previous-floor',
      '0.1.9999',
      '--work-dir',
      path.join(dir, 'wa'),
    ],
    a.deps,
  );
  assert.equal(sumA.passed, true);
  assert.equal(sumA.policy.code, 'known-pre-floor-previous');
  assert.equal(
    sumA.results.every((r) => r.passed === false),
    true,
  );
  assert.equal(sumA.positiveControl.passed, true);
  assert.equal(a.calls.length, 4);
  assert.equal(a.calls.filter((c) => c.isPositive).length, 2);
  assert.ok(
    a.calls.filter((c) => c.isPositive).every((c) => c.workDir.includes('positive-control')),
  );
  const diskA = JSON.parse(readFileSync(path.join(dir, 'wa', 'summary.json'), 'utf8'));
  assert.equal(diskA.passed, true);
  assert.equal(
    diskA.results.some((r) => r.failureReason === 'simulated lock'),
    true,
  );

  // 2. Post-floor N-1 fails even though positive control passes -> hard fail.
  const b = makeDeps({ realPasses: false, positiveControlPasses: true });
  const sumB = await executeSmoke(
    [
      ...common,
      '--previous-version',
      '0.1.10021',
      '--require-previous-floor',
      '0.1.9999',
      '--work-dir',
      path.join(dir, 'wb'),
    ],
    b.deps,
  );
  assert.equal(sumB.passed, false);
  assert.equal(sumB.policy.code, 'post-floor-previous-failed');

  // 3. Candidate mechanism broken too -> hard fail.
  const c = makeDeps({ realPasses: false, positiveControlPasses: false });
  const sumC = await executeSmoke(
    [
      ...common,
      '--previous-version',
      '0.1.9803',
      '--require-previous-floor',
      '0.1.9999',
      '--work-dir',
      path.join(dir, 'wc'),
    ],
    c.deps,
  );
  assert.equal(sumC.passed, false);
  assert.equal(sumC.policy.code, 'candidate-self-update-failed');

  // 4. Real upgrade passes -> no extra positive-control run.
  const d = makeDeps({ realPasses: true, positiveControlPasses: true });
  const sumD = await executeSmoke(
    [
      ...common,
      '--previous-version',
      '0.1.9803',
      '--require-previous-floor',
      '0.1.9999',
      '--work-dir',
      path.join(dir, 'wd'),
    ],
    d.deps,
  );
  assert.equal(sumD.passed, true);
  assert.equal(sumD.policy, undefined);
  assert.equal(d.calls.length, 2);

  // 5. Without floor policy, real failure still blocks after running no fallback.
  const e = makeDeps({ realPasses: false, positiveControlPasses: true });
  const sumE = await executeSmoke([...common, '--work-dir', path.join(dir, 'we')], e.deps);
  assert.equal(sumE.passed, false);
  assert.equal(e.calls.length, 2);
});

test('resolveTarBinary pins Windows System32 bsdtar so MSYS GNU tar cannot shadow zip support', () => {
  assert.equal(
    resolveTarBinary({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' } }),
    path.join('C:\\Windows', 'System32', 'tar.exe'),
  );
  assert.equal(
    resolveTarBinary({ platform: 'win32', env: {} }),
    path.join('C:\\Windows', 'System32', 'tar.exe'),
  );
  assert.equal(resolveTarBinary({ platform: 'darwin', env: {} }), 'tar');
  assert.equal(resolveTarBinary({ platform: 'linux', env: {} }), 'tar');
});

function makeCrc32Table() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}

function crc32(buf, table) {
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildMinimalZip(entries) {
  const table = makeCrc32Table();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content);
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw, table);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compressed.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

test('extractZip extracts a real .zip archive end-to-end on bsdtar hosts', (t) => {
  const ver = spawnSync(resolveTarBinary(), ['--version'], { encoding: 'utf8' });
  const isBsdtar = /bsdtar/i.test(`${ver.stdout}${ver.stderr}`);
  if (!isBsdtar) {
    t.skip(
      `local tar is not bsdtar (${String(ver.stdout).split('\n')[0]}); real .zip bsdtar path verified on macOS and Windows`,
    );
    return;
  }
  const dir = makeTempDir(t);
  const zipFile = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
  writeFileSync(
    zipFile,
    buildMinimalZip([
      ['Cairn.exe', Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03])],
      ['nsh/nsh-updater.json', '{"version":"0.2.0","url":"https://example.invalid"}'],
    ]),
  );
  const dest = path.join(dir, 'extract-out');
  extractZip(zipFile, dest);
  const root = locatePackagedAppRoot(dest);
  assert.deepEqual(
    readFileSync(path.join(root, 'Cairn.exe')),
    Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]),
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'nsh', 'nsh-updater.json'), 'utf8')).version,
    '0.2.0',
  );
});

test('detectCandidateVersion reads packaged version first and falls back to canonical zip name', (t) => {
  const dir = makeTempDir(t);
  const appRoot = path.join(dir, 'app');
  mkdirSync(path.join(appRoot, 'nsh'), { recursive: true });
  writeFileSync(path.join(appRoot, 'nsh', 'nsh.json'), '{"version":"0.1.10014"}');
  writeFileSync(path.join(appRoot, 'nsh', 'app.json'), '{"version":"9.9.9"}');
  assert.equal(
    detectCandidateVersion({
      candidateZip: path.join(dir, 'Cairn-0.1.99999-windows-x86_64.zip'),
      candidateAppRoot: appRoot,
    }),
    '0.1.10014',
  );

  rmSync(path.join(appRoot, 'nsh', 'nsh.json'));
  rmSync(path.join(appRoot, 'nsh', 'app.json'));
  writeFileSync(path.join(appRoot, 'nsh', 'nsh-updater.json'), '{"version":"0.1.10014"}');
  assert.equal(
    detectCandidateVersion({
      candidateZip: path.join(dir, 'Cairn-0.1.99999-windows-x86_64.zip'),
      candidateAppRoot: appRoot,
    }),
    '0.1.10014',
  );

  assert.equal(
    detectCandidateVersion({
      candidateZip: path.join(dir, 'Cairn-0.1.10014-windows-x86_64.zip'),
      candidateAppRoot: appRoot,
    }),
    '0.1.10014',
  );
  rmSync(path.join(appRoot, 'nsh', 'nsh-updater.json'));
  assert.equal(
    detectCandidateVersion({
      candidateZip: path.join(dir, 'My-App-0.2.1-rc.1-windows-x86_64.zip'),
      candidateAppRoot: appRoot,
    }),
    '0.2.1-rc.1',
  );
  assert.throws(
    () =>
      detectCandidateVersion({
        candidateZip: path.join(dir, 'local.zip'),
        candidateAppRoot: appRoot,
      }),
    /Cannot determine candidate version/,
  );
});

test('prepareStampedManifestEntry stamps version into an isolated nsh.json without touching source', (t) => {
  const dir = makeTempDir(t);
  const entryDir = path.join(dir, 'repo-entry');
  mkdirSync(entryDir, { recursive: true });
  const sourceConfig = {
    id: 'dev.cairn.nsh',
    version: '0.1.0',
    updater: { url: 'https://example.invalid/latest.json', publicKey: 'KEY' },
  };
  writeFileSync(path.join(entryDir, 'nsh.json'), JSON.stringify(sourceConfig));
  const before = readFileSync(path.join(entryDir, 'nsh.json'), 'utf8');

  const targetDir = path.join(dir, 'work', 'manifest-entry');
  const stamped = prepareStampedManifestEntry({
    entry: entryDir,
    repoRoot: dir,
    version: '0.1.10014',
    targetDir,
  });
  assert.equal(stamped.entryDir, targetDir);
  assert.equal(stamped.version, '0.1.10014');
  assert.equal(readFileSync(path.join(entryDir, 'nsh.json'), 'utf8'), before);
  const written = JSON.parse(readFileSync(path.join(targetDir, 'nsh.json'), 'utf8'));
  assert.deepEqual(written, { ...sourceConfig, version: '0.1.10014' });
  assert.equal(stamped.entryPath, path.join(targetDir, 'App.tsx'));
  assert.equal(statSync(stamped.entryPath).isFile(), true);

  prepareStampedManifestEntry({
    entry: entryDir,
    repoRoot: dir,
    version: '0.1.10014',
    targetDir,
    updaterPublicKey: 'EPH-PUBLIC-KEY',
  });
  const withKey = JSON.parse(readFileSync(path.join(targetDir, 'nsh.json'), 'utf8'));
  assert.equal(withKey.updater.publicKey, 'EPH-PUBLIC-KEY');
  assert.equal(withKey.updater.url, sourceConfig.updater.url);
});

test('executeSmoke signs with stamped candidate-version entry and rejects manifest version drift', async (t) => {
  const dir = makeTempDir(t);
  const archiveFile = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
  writeFileSync(archiveFile, Buffer.from('candidate-archive'));
  writeFileSync(path.join(dir, 'key'), 'secret-key');

  let seenEntry = null;
  const summary = await executeSmoke(
    [
      '--candidate-zip',
      archiveFile,
      '--key-file',
      path.join(dir, 'key'),
      '--work-dir',
      path.join(dir, 'w-stamp'),
      '--mode',
      'candidate-only',
      '--skip-reason',
      'unit-test smoke of entry stamping',
    ],
    {
      extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'app'), 'new'),
      buildUpdateManifest: ({ manifestDir, entry }) => {
        seenEntry = entry;
        const stamped = JSON.parse(
          readFileSync(path.join(path.dirname(entry), 'nsh.json'), 'utf8'),
        );
        assert.equal(stamped.version, '0.2.0');
        assert.equal(stamped.id, 'dev.cairn.nsh');
        writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
        writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
      },
      cleanupProcesses: async () => {},
      runCandidateOnlyCheck: async () => ({
        passed: true,
        label: 'candidate-only',
        checks: [],
        failureReason: null,
      }),
    },
  );
  assert.equal(summary.passed, true, JSON.stringify(summary));
  assert.equal(summary.toVersion, '0.2.0');
  assert.equal(seenEntry, path.join(dir, 'w-stamp', 'manifest-entry', 'App.tsx'));

  const driftSummary = await executeSmoke(
    [
      '--candidate-zip',
      archiveFile,
      '--key-file',
      path.join(dir, 'key'),
      '--work-dir',
      path.join(dir, 'w-drift'),
      '--mode',
      'candidate-only',
      '--skip-reason',
      'unit-test manifest version mismatch guard',
    ],
    {
      extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'app'), 'new'),
      buildUpdateManifest: ({ manifestDir }) => {
        writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.1.0"}');
        writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
      },
      cleanupProcesses: async () => {},
    },
  );
  assert.equal(driftSummary.passed, false);
  assert.match(
    driftSummary.failureReason,
    /latest\.json version 0\.1\.0 does not match candidate version 0\.2\.0/,
  );
});

test('parseSmokeArgs accepts --mode busy-host and still rejects unknown modes', () => {
  const base = [
    '--candidate-zip',
    '/tmp/candidate.zip',
    '--previous-zip',
    '/tmp/previous.zip',
    '--key-file',
    '/tmp/key',
    '--work-dir',
    '/tmp/w-busy',
  ];
  const parsed = parseSmokeArgs([...base, '--mode', 'busy-host']);
  assert.equal(parsed.mode, 'busy-host');
  assert.throws(() => parseSmokeArgs([...base, '--mode', 'busy']), /Invalid --mode/);
});

test('busy-host pure helpers build pinned Windows commands and evaluate evidence strictly', () => {
  const env = { SystemRoot: 'C:\\Windows' };
  const w = buildBusyHostWorkerSpec({
    runtimeDir: 'D:\\work\\external-runtime',
    heartbeatFile: "D:\\work\\beat's.log",
    iterations: 20,
    env,
  });
  assert.match(w.command, /powershell\.exe$/i);
  assert.equal(w.cwd, 'D:\\work\\external-runtime');
  assert.ok(w.args.join(' ').includes("beat''s.log"));
  assert.equal(w.args.includes('-NonInteractive'), true);

  const lock = buildLeftoverLockSpec({ lockDir: 'D:\\app\\.nsh-updater-staged-x', env });
  assert.match(lock.command, /PING\.EXE$/i);
  assert.deepEqual(lock.args, ['-n', '1800', '127.0.0.1']);

  assert.equal(countNonEmptyLines('a\n\nb\r\n  \n'), 2);
  const good = evaluateBusyHostEvidence({
    beatsBeforeQuit: 3,
    beatsAfterSwap: 8,
    workerAliveAfter: true,
    lockHolderAliveDuringSwap: true,
  });
  assert.equal(good.ok, true);
  assert.equal(good.checks.length, 3);

  const killed = evaluateBusyHostEvidence({
    beatsBeforeQuit: 3,
    beatsAfterSwap: 8,
    workerAliveAfter: false,
    lockHolderAliveDuringSwap: true,
  });
  assert.equal(killed.ok, false);

  const stalled = evaluateBusyHostEvidence({
    beatsBeforeQuit: 3,
    beatsAfterSwap: 3,
    workerAliveAfter: true,
    lockHolderAliveDuringSwap: true,
  });
  assert.equal(stalled.ok, false);

  const lockReleased = evaluateBusyHostEvidence({
    beatsBeforeQuit: 3,
    beatsAfterSwap: 8,
    workerAliveAfter: true,
    lockHolderAliveDuringSwap: false,
  });
  assert.equal(lockReleased.ok, false);
});

test('setupBusyHostScenario places workers outside install and seeds leftover staging dirs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'busy-setup-'));
  try {
    const installDir = path.join(dir, 'app');
    const baseDir = path.join(dir, 'scenario-base');
    mkdirSync(installDir, { recursive: true });
    const spawned = [];
    const fakeSpawn = (command, args, options) => {
      const child = {
        pid: 5000 + spawned.length,
        command,
        args,
        options,
        killed: false,
        on() {},
        kill() {
          this.killed = true;
        },
      };
      spawned.push(child);
      return child;
    };
    const ctx = setupBusyHostScenario({ baseDir, installDir, spawnImpl: fakeSpawn, env: {} });
    assert.equal(ctx.staleDirs.length, 2);
    for (const stale of ctx.staleDirs) {
      assert.ok(stale.startsWith(path.dirname(installDir) + path.sep));
      assert.ok(existsSync(path.join(stale, 'stale-payload.bin')));
    }
    assert.ok(!ctx.externalRuntimeDir.startsWith(installDir + path.sep));
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].options.cwd, ctx.externalRuntimeDir);
    assert.equal(spawned[1].options.cwd, ctx.staleDirs[0]);
    assert.throws(
      () =>
        setupBusyHostScenario({
          baseDir: path.join(installDir, 'inside'),
          installDir,
          spawnImpl: fakeSpawn,
          env: {},
        }),
      /must live outside <install>/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executeSmoke busy-host mode dispatches single busy scenario and passes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smoke-busy-pass-'));
  try {
    const candidateZip = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
    const previousZip = path.join(dir, 'previous.zip');
    writeFileSync(candidateZip, 'zip');
    writeFileSync(previousZip, 'zip-prev');
    writeFileSync(path.join(dir, 'key'), 'secret');
    const calls = [];
    const summary = await executeSmoke(
      [
        '--candidate-zip',
        candidateZip,
        '--previous-zip',
        previousZip,
        '--key-file',
        path.join(dir, 'key'),
        '--work-dir',
        path.join(dir, 'work'),
        '--mode',
        'busy-host',
      ],
      {
        extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'app'), 'new'),
        buildUpdateManifest: ({ manifestDir }) => {
          writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
          writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
        },
        cleanupProcesses: async () => {},
        runOneInstallPath: async (args) => {
          calls.push({ label: args.label, action: args.action, busyHost: args.busyHost });
          return { label: args.label, passed: true, checks: [], failureReason: null };
        },
      },
    );
    assert.equal(summary.passed, true, JSON.stringify(summary));
    assert.equal(summary.results.length, 1);
    assert.deepEqual(calls, [{ label: 'quit-with-busy-host', action: 'quit', busyHost: true }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executeSmoke busy-host pre-floor failure runs same-scenario positive control and warns', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smoke-busy-floor-'));
  try {
    const candidateZip = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
    const previousZip = path.join(dir, 'Cairn-0.1.9803-windows-x.zip');
    writeFileSync(candidateZip, 'zip');
    writeFileSync(previousZip, 'zip-prev');
    writeFileSync(path.join(dir, 'key'), 'secret');
    const calls = [];
    const summary = await executeSmoke(
      [
        '--candidate-zip',
        candidateZip,
        '--previous-zip',
        previousZip,
        '--key-file',
        path.join(dir, 'key'),
        '--work-dir',
        path.join(dir, 'work'),
        '--mode',
        'busy-host',
        '--require-previous-floor',
        '0.1.9999',
      ],
      {
        extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'app'), 'new'),
        buildUpdateManifest: ({ manifestDir }) => {
          writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
          writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
        },
        cleanupProcesses: async () => {},
        runOneInstallPath: async (args) => {
          calls.push(args);
          const isSynthetic =
            Boolean(args.syntheticAppRoot) || args.opts.workDir.includes('positive-control');
          return {
            label: args.label,
            passed: isSynthetic,
            checks: [],
            failureReason: isSynthetic ? null : 'legacy install lock under load',
          };
        },
      },
    );
    assert.equal(summary.passed, true, JSON.stringify(summary));
    assert.equal(summary.policy.code, 'known-pre-floor-previous');
    assert.equal(summary.positiveControl.passed, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].busyHost, true);
    assert.equal(calls[1].busyHost, true, 'positive control must exercise busy-host scenario too');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executeSmoke busy-host fails closed when candidate positive control also fails', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smoke-busy-fail-'));
  try {
    const candidateZip = path.join(dir, 'Cairn-0.2.0-windows-x86_64.zip');
    const previousZip = path.join(dir, 'previous.zip');
    writeFileSync(candidateZip, 'zip');
    writeFileSync(previousZip, 'zip-prev');
    writeFileSync(path.join(dir, 'key'), 'secret');
    const summary = await executeSmoke(
      [
        '--candidate-zip',
        candidateZip,
        '--previous-zip',
        previousZip,
        '--key-file',
        path.join(dir, 'key'),
        '--work-dir',
        path.join(dir, 'work'),
        '--mode',
        'busy-host',
        '--require-previous-floor',
        '0.1.9999',
      ],
      {
        extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'app'), 'new'),
        buildUpdateManifest: ({ manifestDir }) => {
          writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.2.0"}');
          writeFileSync(path.join(manifestDir, 'latest.json.sig'), 'sig');
        },
        cleanupProcesses: async () => {},
        runOneInstallPath: async (args) => ({
          label: args.label,
          passed: false,
          checks: [],
          failureReason: 'busy external host killed during update',
        }),
      },
    );
    assert.equal(summary.passed, false);
    assert.equal(summary.policy.code, 'candidate-self-update-failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('busy-host helper lifetimes never expire inside a worst-case upgrade window', () => {
  // Worst-case quit-to-install budget from DEFAULT_TIMEOUTS: stage + quitExit + relaunch + healthy.
  const maxScenarioBudgetMs = 180_000 + 180_000 + 180_000 + 15_000 + 60_000;
  const defaultWorker = buildBusyHostWorkerSpec({
    runtimeDir: 'D:\\rt',
    heartbeatFile: 'D:\\rt\\hb.log',
  });
  // Parse iterations count from loop condition `for ($i = 0; $i -lt N; $i++)`.
  const m = defaultWorker.args.join(' ').match(/\$i -lt (\d+)/);
  assert.ok(m, 'worker script has numeric loop bound');
  const iterations = Number(m[1]);
  const check = assertBusyHostHelperBudgetSufficient({
    workerIterations: iterations,
    pingCount: 1800,
    minBudgetMs: maxScenarioBudgetMs,
  });
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(
    assertBusyHostHelperBudgetSufficient({ workerIterations: 160, pingCount: 160 }).ok,
    false,
    'short 160-iteration budgets (which expired mid-smoke) must be rejected',
  );
});

test('launchApp seeds close-on-quit storage.json into isolated profile before spawning', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cairn-launch-seed-'));
  try {
    const cwdDir = path.join(dir, 'cwd');
    const launched = launchApp(process.execPath, {
      workDir: cwdDir,
      logPath: path.join(dir, 'logs', 'app.log'),
    });
    assert.equal(typeof launched.pid, 'number');
    const cfg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'apps/nsh/nsh.json'), 'utf8'));
    const appData = path.join(cwdDir, 'profile', 'Roaming');
    const storageFile = path.join(appData, cfg.id, 'storage.json');
    assert.ok(existsSync(storageFile), `expected pre-launch storage.json at ${storageFile}`);
    const parsed = JSON.parse(readFileSync(storageFile, 'utf8'));
    assert.equal(parsed['cairn.close-behavior.v1'], 'quit');
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 500));
    rmSync(dir, { recursive: true, force: true });
  }
});

function stageSimulatedGeneration(
  installDir,
  payloadSrc,
  generation,
  baseGeneration = 'base-0.0.1',
) {
  const genDir = path.join(installDir, 'versions', generation);
  mkdirSync(path.dirname(genDir), { recursive: true });
  if (!existsSync(genDir)) copyDirContents(payloadSrc, genDir);
  const stateDir = path.join(installDir, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, 'current.json'),
    JSON.stringify({ generation, previous: baseGeneration, switchedAtUnixMs: 1_700_000_000_000 }),
  );
  writeFileSync(
    path.join(stateDir, 'update-result.json'),
    JSON.stringify({ outcome: 'activated', generation, phase: 'pointer-switched' }),
  );
  writeFileSync(
    path.join(stateDir, 'pending-boot.json'),
    JSON.stringify({ candidate: generation }),
  );
  return genDir;
}

function commitSimulatedBootHealth(installDir, generation) {
  writeFileSync(
    path.join(installDir, 'state', 'update-result.json'),
    JSON.stringify({ outcome: 'ok', generation, phase: 'healthy' }),
  );
  rmSync(path.join(installDir, 'state', 'pending-boot.json'), { force: true });
}

test('readActiveGenerationInfo resolves versions/<gen> pointer and rejects traversal', (t) => {
  const dir = makeTempDir(t);
  const installDir = path.join(dir, 'install');
  const genDir = path.join(installDir, 'versions', '0.1.10111-abcd1234');
  mkdirSync(genDir, { recursive: true });
  writeFileSync(path.join(genDir, 'Cairn.exe'), 'gen-exe');
  mkdirSync(path.join(installDir, 'state'), { recursive: true });
  writeFileSync(
    path.join(installDir, 'state', 'current.json'),
    JSON.stringify({ generation: '0.1.10111-abcd1234' }),
  );
  const info = smokeExports.readActiveGenerationInfo(installDir);
  assert.ok(info, 'expected active generation info');
  assert.equal(info.generation, '0.1.10111-abcd1234');
  assert.equal(info.generationDir, genDir);

  writeFileSync(
    path.join(installDir, 'state', 'current.json'),
    JSON.stringify({ generation: '../../escape' }),
  );
  assert.equal(smokeExports.readActiveGenerationInfo(installDir), null);

  writeFileSync(
    path.join(installDir, 'state', 'current.json'),
    JSON.stringify({ generation: 'missing-dir' }),
  );
  assert.equal(smokeExports.readActiveGenerationInfo(installDir), null);
});

test('checkActiveInstallPayload hashes versions/<gen> for pointer installs and <install> for flat', (t) => {
  const h = makeRunOnePathHarness(t);
  const installDir = path.join(h.dir, 'install-active');
  copyDirContents(h.oldSrc, installDir);
  const genId = '0.1.10111-feedface';
  stageSimulatedGeneration(installDir, h.newSrc, genId);
  const versioned = smokeExports.checkActiveInstallPayload(installDir, h.expectedHashes);
  assert.equal(versioned.mode, 'versioned-generation');
  assert.equal(versioned.ok, true, JSON.stringify(versioned));
  assert.equal(versioned.generation, genId);

  // Roll pointer back to a stale base generation -> must fail payload comparison.
  const baseDir = stageSimulatedGeneration(installDir, h.oldSrc, 'base-0.0.1', 'base-0.0.1');
  assert.ok(existsSync(path.join(baseDir, 'Cairn.exe')));
  writeFileSync(
    path.join(installDir, 'state', 'current.json'),
    JSON.stringify({ generation: 'base-0.0.1', previous: null }),
  );
  const rolledBack = smokeExports.checkActiveInstallPayload(installDir, h.expectedHashes);
  assert.equal(rolledBack.ok, false, 'pointer rolled back to old payload must fail check');

  const flatDir = path.join(h.dir, 'install-flat');
  copyDirContents(h.newSrc, flatDir);
  const flat = smokeExports.checkActiveInstallPayload(flatDir, h.expectedHashes);
  assert.equal(flat.mode, 'flat');
  assert.equal(flat.ok, true);
});

test('versioned quit flow: pointer activation, handoff outer launcher, health commit, outer+inner close', async (t) => {
  const h = makeRunOnePathHarness(t);
  const syn = path.join(h.dir, 'syn-quit');
  prepareSyntheticPreviousAppRoot(h.newSrc, syn, '0.0.1');
  const genId = '0.1.10111-cafebabe';
  const baseId = 'base-0.0.1';
  const procs = new Map();
  let pidSeq = 9000;
  const closeCalls = [];
  const launchedExes = [];
  let relaunchedReady = false;
  let installDirRef = null;

  let firstLaunchDone = false;
  let outerPid = null;
  let innerPid = null;
  h.deps.launchApp = (exePath) => {
    launchedExes.push(exePath);
    const installDir = path.dirname(exePath);
    installDirRef = installDir;
    if (!firstLaunchDone) {
      firstLaunchDone = true;
      const pid = ++pidSeq;
      procs.set(pid, { pid, exePath, alive: true });
      // Auto-download and stageAndActivate candidate into versions/<gen> before close.
      stageSimulatedGeneration(installDir, h.newSrc, genId, baseId);
      return { pid, exePath };
    }
    const content = readFileSync(exePath, 'utf8');
    relaunchedReady = content === 'outer-launcher-bytes';
    outerPid = ++pidSeq;
    innerPid = ++pidSeq;
    procs.set(outerPid, {
      pid: outerPid,
      exePath: path.join(installDir, 'Cairn.exe'),
      alive: true,
    });
    procs.set(innerPid, {
      pid: innerPid,
      exePath: path.join(installDir, 'versions', genId, 'Cairn.exe'),
      alive: true,
    });
    return { pid: outerPid, exePath };
  };
  h.deps.isPidAlive = (pid) => Boolean(procs.get(pid)?.alive);
  h.deps.findProcessesUnder = () =>
    [...procs.values()].filter((p) => p.alive).map((p) => ({ pid: p.pid, exePath: p.exePath }));
  h.deps.gracefulCloseProcesses = async (pids) => {
    closeCalls.push([...pids]);
    for (const pid of pids) {
      if (procs.has(pid)) procs.get(pid).alive = false;
    }
    if (closeCalls.length === 1) {
      // Handoff (--launch 0): replace <install>/Cairn.exe with outer launcher, retire flat nsh/.
      const retired = path.join(installDirRef, 'retired', 'flat-1');
      mkdirSync(retired, { recursive: true });
      writeFileSync(path.join(installDirRef, 'Cairn.exe'), 'outer-launcher-bytes');
      const nshDir = path.join(installDirRef, 'nsh');
      if (existsSync(nshDir)) renameSync(nshDir, path.join(retired, 'nsh'));
    }
    const remaining = pids.filter((pid) => procs.get(pid)?.alive);
    return {
      allExited: remaining.length === 0,
      remainingPids: remaining,
      attempts: ['close-main-window'],
    };
  };
  h.deps.sleep = async () => {
    if (outerPid !== null && installDirRef) {
      commitSimulatedBootHealth(installDirRef, genId);
    }
  };

  const opts = {
    workDir: path.join(h.dir, 'work-syn-quit'),
    stageTimeoutMs: 4000,
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'quit-to-install',
    action: 'quit',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    syntheticAppRoot: syn,
    deps: h.deps,
  });
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(relaunchedReady, true, 'relaunch must start via handoff-installed outer launcher');
  const afterQuit = result.checks.find(
    (c) => c.name === 'on-disk-files-match-candidate-after-quit',
  );
  assert.equal(afterQuit.mode, 'versioned-generation');
  assert.equal(afterQuit.generation, genId);
  assert.ok(
    result.checks.some((c) => c.name === 'candidate-boot-health-committed' && c.ok === true),
    'versioned relaunch must commit boot health (update-result outcome ok, pending-boot cleared)',
  );
  const lastClose = closeCalls[closeCalls.length - 1];
  assert.ok(
    lastClose.includes(outerPid) && lastClose.includes(innerPid),
    `close must target both outer and inner PIDs: ${JSON.stringify(closeCalls)}`,
  );
});

test('versioned manual flow: verifies active generation payload and closes outer+inner after relaunch', async (t) => {
  const h = makeRunOnePathHarness(t);
  const syn = path.join(h.dir, 'syn-manual');
  prepareSyntheticPreviousAppRoot(h.newSrc, syn, '0.0.1');
  const genId = '0.1.10111-beefcafe';
  const procs = new Map();
  let pidSeq = 12000;
  const closeCalls = [];
  let installDirRef = null;
  let bootPendingHealth = false;

  h.deps.launchApp = (exePath) => {
    const installDir = path.dirname(exePath);
    installDirRef = installDir;
    const pid = ++pidSeq;
    procs.set(pid, { pid, exePath, alive: true });
    return { pid, exePath };
  };
  h.deps.runUiAutomationInvoke = () => {
    // C3 relaunch(): stage candidate generation, switch pointer, spawn handoff --launch 1, quit self.
    stageSimulatedGeneration(installDirRef, h.newSrc, genId);
    const retired = path.join(installDirRef, 'retired', 'flat-manual');
    mkdirSync(retired, { recursive: true });
    writeFileSync(path.join(installDirRef, 'Cairn.exe'), 'outer-launcher-bytes');
    const nshDir = path.join(installDirRef, 'nsh');
    if (existsSync(nshDir)) renameSync(nshDir, path.join(retired, 'nsh'));
    for (const p of procs.values()) p.alive = false;
    const outerPid = ++pidSeq;
    const innerPid = ++pidSeq;
    procs.set(outerPid, {
      pid: outerPid,
      exePath: path.join(installDirRef, 'Cairn.exe'),
      alive: true,
    });
    procs.set(innerPid, {
      pid: innerPid,
      exePath: path.join(installDirRef, 'versions', genId, 'Cairn.exe'),
      alive: true,
    });
    bootPendingHealth = true;
    return 'INVOKED|sidebar-update-btn|Restart';
  };
  h.deps.isPidAlive = (pid) => Boolean(procs.get(pid)?.alive);
  h.deps.findProcessesUnder = () =>
    [...procs.values()].filter((p) => p.alive).map((p) => ({ pid: p.pid, exePath: p.exePath }));
  h.deps.gracefulCloseProcesses = async (pids) => {
    closeCalls.push([...pids]);
    for (const pid of pids) {
      if (procs.has(pid)) procs.get(pid).alive = false;
    }
    const remaining = pids.filter((pid) => procs.get(pid)?.alive);
    return {
      allExited: remaining.length === 0,
      remainingPids: remaining,
      attempts: ['close-main-window'],
    };
  };
  h.deps.sleep = async () => {
    if (bootPendingHealth && installDirRef) {
      commitSimulatedBootHealth(installDirRef, genId);
      bootPendingHealth = false;
    }
  };

  const opts = {
    workDir: path.join(h.dir, 'work-syn-manual'),
    stageTimeoutMs: 4000,
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10, relaunchMs: 1200, uiaInvokeMs: 10_000 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'manual-restart',
    action: 'manual',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    syntheticAppRoot: syn,
    deps: h.deps,
  });
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.ok(result.checks.some((c) => c.name === 'manual-install-swapped-and-relaunched' && c.ok));
});

test('versioned manual flow: waits for old pid exit and relaunch before running health check', async (t) => {
  const h = makeRunOnePathHarness(t);
  const syn = path.join(h.dir, 'syn-manual-race');
  prepareSyntheticPreviousAppRoot(h.newSrc, syn, '0.0.1');
  const genId = '0.1.10124-racebeef';
  const procs = new Map();
  let pidSeq = 13000;
  let installDirRef = null;
  let oldPid = null;
  let uiaInvoked = false;
  let pollsAfterUia = 0;
  let relaunched = false;
  let bootPendingHealth = false;

  h.deps.launchApp = (exePath) => {
    const installDir = path.dirname(exePath);
    installDirRef = installDir;
    const pid = ++pidSeq;
    oldPid = pid;
    procs.set(pid, { pid, exePath, exeName: 'Cairn.exe', alive: true });
    stageSimulatedGeneration(installDirRef, h.newSrc, genId);
    const bootPid = ++pidSeq;
    procs.set(bootPid, {
      pid: bootPid,
      exePath: path.join(installDirRef, 'state', `.bootstrap-outer-${pid}.exe`),
      exeName: `.bootstrap-outer-${pid}.exe`,
      alive: true,
    });
    return { pid, exePath };
  };
  h.deps.runUiAutomationInvoke = () => {
    uiaInvoked = true;
    return 'INVOKED|sidebar-update-btn|Restart';
  };
  h.deps.isPidAlive = (pid) => Boolean(procs.get(pid)?.alive);
  h.deps.findProcessesUnder = () => {
    if (uiaInvoked && !relaunched) {
      pollsAfterUia += 1;
      if (pollsAfterUia >= 2) {
        for (const p of procs.values()) p.alive = false;
        const outerPid = ++pidSeq;
        const innerPid = ++pidSeq;
        procs.set(outerPid, {
          pid: outerPid,
          exePath: path.join(installDirRef, 'Cairn.exe'),
          exeName: 'Cairn.exe',
          alive: true,
        });
        procs.set(innerPid, {
          pid: innerPid,
          exePath: path.join(installDirRef, 'versions', genId, 'Cairn.exe'),
          exeName: 'Cairn.exe',
          alive: true,
        });
        relaunched = true;
        bootPendingHealth = true;
      }
    }
    return [...procs.values()]
      .filter((p) => p.alive)
      .map((p) => ({ pid: p.pid, exePath: p.exePath, exeName: p.exeName }));
  };
  h.deps.gracefulCloseProcesses = async (pids) => {
    for (const pid of pids) {
      if (procs.has(pid)) procs.get(pid).alive = false;
    }
    return { allExited: true, remainingPids: [], attempts: ['close-main-window'] };
  };
  h.deps.sleep = async () => {
    if (bootPendingHealth && installDirRef) {
      commitSimulatedBootHealth(installDirRef, genId);
      bootPendingHealth = false;
    }
  };

  const opts = {
    workDir: path.join(h.dir, 'work-syn-manual-race'),
    stageTimeoutMs: 4000,
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10, relaunchMs: 5000, uiaInvokeMs: 10_000 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'manual-restart',
    action: 'manual',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    syntheticAppRoot: syn,
    deps: h.deps,
  });
  assert.equal(relaunched, true, 'must wait for old pid to exit and candidate to relaunch');
  assert.equal(procs.get(oldPid)?.alive, false, 'old pid must be gone before health check');
  assert.equal(result.passed, true, JSON.stringify(result));
});

test('versioned negative control: rollback to base generation fails versioned quit gate', async (t) => {
  const h = makeRunOnePathHarness(t);
  const syn = path.join(h.dir, 'syn-rollback');
  prepareSyntheticPreviousAppRoot(h.newSrc, syn, '0.0.1');
  const baseId = 'base-0.0.1';
  const candGen = '0.1.10111-rollback0';
  const procs = new Map();
  let installDirRef = null;
  let closedOnce = false;

  h.deps.launchApp = (exePath) => {
    installDirRef = path.dirname(exePath);
    const pid = 15000 + procs.size;
    procs.set(pid, { pid, exePath, alive: true });
    if (!closedOnce) {
      stageSimulatedGeneration(installDirRef, h.newSrc, candGen, baseId);
    }
    return { pid, exePath };
  };
  h.deps.gracefulCloseProcesses = async (pids) => {
    for (const pid of pids) {
      if (procs.has(pid)) procs.get(pid).alive = false;
    }
    if (!closedOnce) {
      closedOnce = true;
      // Candidate boot fails health watch -> outer rolls pointer back to base snapshot.
      const baseGenDir = path.join(installDirRef, 'versions', baseId);
      mkdirSync(path.dirname(baseGenDir), { recursive: true });
      copyDirContents(h.oldSrc, baseGenDir);
      writeFileSync(path.join(baseGenDir, 'nsh', 'app.json'), JSON.stringify({ version: '0.0.1' }));
      writeFileSync(
        path.join(installDirRef, 'state', 'current.json'),
        JSON.stringify({ generation: baseId, previous: null }),
      );
      writeFileSync(
        path.join(installDirRef, 'state', 'update-result.json'),
        JSON.stringify({
          outcome: 'rolled-back',
          generation: baseId,
          phase: 'candidate-exited-before-healthy',
        }),
      );
      writeFileSync(path.join(installDirRef, 'Cairn.exe'), 'outer-launcher-bytes');
    }
    return { allExited: true, remainingPids: [], attempts: ['close-main-window'] };
  };
  h.deps.isPidAlive = (pid) => Boolean(procs.get(pid)?.alive);
  h.deps.findProcessesUnder = () =>
    [...procs.values()].filter((p) => p.alive).map((p) => ({ pid: p.pid, exePath: p.exePath }));

  const opts = {
    workDir: path.join(h.dir, 'work-syn-rb'),
    stageTimeoutMs: 3000,
    timeouts: { quitExitMs: 10_000, healthyRunMs: 10 },
  };
  const server = { baseUrl: 'http://127.0.0.1:50001', archiveServedFully: () => true };
  const result = await runOneInstallPath({
    label: 'quit-to-install',
    action: 'quit',
    opts,
    server,
    expectedHashes: h.expectedHashes,
    syntheticAppRoot: syn,
    deps: h.deps,
  });
  assert.equal(result.passed, false, 'rolled-back candidate must never pass the release gate');
});

test('UIAutomation PowerShell script scopes to process windows and retries transient FindAll errors', () => {
  const ps = buildUiInvokePowerShell();
  assert.match(ps, /TreeScope\]::Children/);
  assert.match(ps, /try\s*\{[\s\S]*?FindAll\([\s\S]*?\}\s*catch\s*\{/);
  assert.match(ps, /UIA_LAST_ERROR\|/);
});

test('waitForBusyHostHeartbeat tolerates slow PowerShell cold-start (>3.5s) and transient read locks, and fails fast if worker exits (#7719)', async () => {
  assert.equal(typeof smokeExports.waitForBusyHostHeartbeat, 'function');
  assert.ok(
    typeof smokeExports.BUSY_HOST_STARTUP_TIMEOUT_MS === 'number' &&
      smokeExports.BUSY_HOST_STARTUP_TIMEOUT_MS >= 15_000,
  );

  let now = 0;
  let sleeps = 0;
  const slowStart = await smokeExports.waitForBusyHostHeartbeat({
    pid: 4242,
    heartbeatFile: 'ignored',
    alive: () => true,
    readHeartbeatCount: () => (now >= 5_000 ? 1 : 0),
    sleepFn: async (ms) => {
      sleeps += 1;
      now += ms;
    },
    nowFn: () => now,
    timeoutMs: 20_000,
    pollIntervalMs: 250,
    minBeats: 1,
  });
  assert.equal(slowStart.ok, true);
  assert.equal(slowStart.workerAlive, true);
  assert.equal(slowStart.beats, 1);
  assert.ok(now >= 5_000 && sleeps >= 1);

  let lockReads = 0;
  let lockNow = 0;
  const postSwap = await smokeExports.waitForBusyHostHeartbeat({
    pid: 4242,
    heartbeatFile: 'ignored',
    alive: () => true,
    readHeartbeatCount: () => {
      lockReads += 1;
      return lockReads <= 2 ? 0 : 6;
    },
    sleepFn: async (ms) => {
      lockNow += ms;
    },
    nowFn: () => lockNow,
    timeoutMs: 3_000,
    pollIntervalMs: 250,
    minBeats: 5,
  });
  assert.equal(postSwap.ok, true);
  assert.equal(postSwap.beats, 6);

  let deadSleeps = 0;
  let deadNow = 0;
  const deadWorker = await smokeExports.waitForBusyHostHeartbeat({
    pid: 4242,
    heartbeatFile: 'ignored',
    alive: () => false,
    readHeartbeatCount: () => 0,
    sleepFn: async (ms) => {
      deadSleeps += 1;
      deadNow += ms;
    },
    nowFn: () => deadNow,
    timeoutMs: 20_000,
    pollIntervalMs: 250,
    minBeats: 1,
  });
  assert.equal(deadWorker.ok, false);
  assert.equal(deadWorker.workerAlive, false);
  assert.equal(deadSleeps, 0);

  const smokeSource = readFileSync(SMOKE_SCRIPT_PATH, 'utf8');
  assert.doesNotMatch(smokeSource, /await sleepFn\(3500\);/);
  assert.match(smokeSource, /waitForBusyHostHeartbeat\(/);
});

test('busy-host worker warms up before Cairn.exe launch, avoids slow cmdlet imports, and cleans up if app exits immediately (#7719)', async () => {
  assert.ok(
    smokeExports.BUSY_HOST_STARTUP_TIMEOUT_MS >= 60_000,
    `expected BUSY_HOST_STARTUP_TIMEOUT_MS >= 60000, got ${smokeExports.BUSY_HOST_STARTUP_TIMEOUT_MS}`,
  );
  const spec = buildBusyHostWorkerSpec({
    runtimeDir: 'D:\\rt',
    heartbeatFile: 'D:\\rt\\hb.log',
    iterations: 10,
  });
  const cmdText = spec.args.join(' ');
  assert.match(cmdText, /\[System\.IO\.File\]::AppendAllText\(/);
  assert.match(cmdText, /\[System\.Threading\.Thread\]::Sleep\(700\)/);
  assert.doesNotMatch(cmdText, /\bAdd-Content\b/);
  assert.doesNotMatch(cmdText, /\bStart-Sleep\b/);

  const dir = mkdtempSync(path.join(tmpdir(), 'smoke-busy-order-'));
  try {
    const workDir = path.join(dir, 'work');
    const prevZip = path.join(dir, 'prev.zip');
    writeFileSync(prevZip, 'zip');
    const order = [];
    const killed = [];
    let nextPid = 9000;
    const res = await runOneInstallPath({
      label: 'quit-with-busy-host',
      action: 'quit',
      busyHost: true,
      opts: { workDir, previousZip: prevZip },
      server: { baseUrl: 'http://127.0.0.1:9', archiveServedFully: () => false },
      expectedHashes: new Map(),
      publicKey: 'pub',
      deps: {
        extractZip: (_zip, destDir) => writeAppFixture(path.join(destDir, 'Cairn'), 'old'),
        spawn: (command, _args, spawnOpts) => {
          const pid = ++nextPid;
          order.push(`spawn:${path.basename(command)}`);
          if (/powershell\.exe$/i.test(command)) {
            writeFileSync(path.join(spawnOpts.cwd, 'heartbeat.log'), 'beat-0\n', 'utf8');
          }
          return {
            pid,
            on: () => {},
            kill: () => {
              killed.push(pid);
            },
          };
        },
        launchApp: () => {
          order.push('launchApp');
          return { pid: 5555 };
        },
        isPidAlive: (pid) => pid !== 5555,
        sleep: async () => {},
        listProcessesUnder: () => [],
        listRelatedProcesses: () => [],
        gracefulCloseProcesses: async () => ({ allExited: true, remainingPids: [], attempts: [] }),
        log: () => {},
      },
    });
    assert.equal(res.passed, false);
    assert.equal(res.failureReason, 'Previous version exited immediately on launch');
    assert.ok(
      order.indexOf('launchApp') > 0,
      `expected busy helpers before launchApp, got ${JSON.stringify(order)}`,
    );
    const busyCheck = res.checks.find((c) => c.name === 'busy-external-work-active-before-update');
    assert.ok(
      busyCheck &&
        busyCheck.ok === true &&
        busyCheck.workerAlive === true &&
        busyCheck.timedOut === false,
    );
    assert.equal(
      killed.length,
      2,
      `expected both busy helpers killed in finally, got ${JSON.stringify(killed)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
