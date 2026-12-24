import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runnerPlatformKey } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { isRunnerWorkIdle } from '../src/self-update/install.js';
import { writeSelfUpdateState } from '../src/self-update/state.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTarGz(sourceDir: string, outPath: string): { sha256: string; size: number } {
  execFileSync('tar', ['-C', sourceDir, '-czf', outPath, '.']);
  const bytes = readFileSync(outPath);
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength,
  };
}

describe('standalone runner self-update', () => {
  test('classifies desktop-bundled, homebrew, docker, development, read-only vs writable standalone installs', async () => {
    const mod = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-class-');
    tempDirs.push(home);
    const writableDir = join(home, 'managed-bin');
    mkdirSync(writableDir, { recursive: true });
    const writableScript = join(writableDir, 'cli.mjs');
    writeFileSync(writableScript, '#!/usr/bin/env node\n');

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: '/Applications/Cairn.app/Contents/Resources/runner/dist/cli.mjs',
        env: {},
      }),
    ).toEqual({ supported: false, reason: 'desktop-bundled' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: 'C:\\Program Files\\Cairn\\resources\\runner\\dist\\cli.mjs',
        env: {},
      }),
    ).toEqual({ supported: false, reason: 'desktop-bundled' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: writableScript,
        env: { CAIRN_DESKTOP_BUNDLED: '1' },
      }),
    ).toEqual({ supported: false, reason: 'desktop-bundled' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: '/opt/homebrew/Cellar/cairn/0.1.700/libexec/cli.mjs',
        env: {},
      }),
    ).toEqual({ supported: false, reason: 'homebrew' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: writableScript,
        env: { container: 'docker' },
      }),
    ).toEqual({ supported: false, reason: 'docker' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: '/repo/apps/daemon/src/cli.ts',
        env: {},
      }),
    ).toEqual({ supported: false, reason: 'development' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: '/repo/node_modules/vitest/dist/workers/entry.mjs',
        env: {},
      }),
    ).toEqual({ supported: false, reason: 'development' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: writableScript,
        env: { VITEST: 'true' },
      }),
    ).toEqual({ supported: false, reason: 'development' });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: writableScript,
        env: {},
        isWritable: () => false,
      }),
    ).toEqual({ supported: false, reason: 'read-only' });

    const versionsDir = mod.selfUpdatePaths(home).versionsDir;
    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: '/usr/local/lib/node_modules/@xiechimon/cairn-cli/dist/cli.mjs',
        env: {},
        isWritable: (path: string) => path === versionsDir,
      }),
    ).toEqual({ supported: true, reason: null });

    expect(
      mod.classifyRunnerInstall({
        cairnHome: home,
        scriptPath: writableScript,
        env: {},
        isWritable: () => true,
      }),
    ).toEqual({ supported: true, reason: null });

    const statePath = mod.selfUpdatePaths(home).stateFile;
    writeSelfUpdateState(home, {
      activeVersion: '0.1.720',
      previousVersion: '0.1.710',
      pending: null,
      blocked: {},
      failures: {},
      notice: null,
    });
    const synced = mod.syncBaseBinaryOverride(home, '0.1.730');
    expect(synced.activeVersion).toBeNull();
    expect(mod.readSelfUpdateState(home).activeVersion).toBeNull();
    expect(existsSync(statePath)).toBe(true);
  });

  test('validates manifest, SHA-256, path traversal, smoke test, and drains active work while ignoring exhausted uploads', async () => {
    const mod = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-drain-');
    tempDirs.push(home);
    const pkgSrc = makeTestTempDir('cairn-su-pkg-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.2.3"); process.exit(0); }\n',
    );
    const goodTar = join(home, 'good.tar.gz');
    const goodMeta = createTarGz(pkgSrc, goodTar);
    const badSmokeSrc = makeTestTempDir('cairn-su-badsmoke-');
    tempDirs.push(badSmokeSrc);
    mkdirSync(join(badSmokeSrc, 'dist'), { recursive: true });
    writeFileSync(join(badSmokeSrc, 'dist', 'cli.mjs'), 'process.exit(2);\n');
    const badSmokeTar = join(home, 'badsmoke.tar.gz');
    const badSmokeMeta = createTarGz(badSmokeSrc, badSmokeTar);

    let mode: 'missing-arch' | 'bad-sha' | 'bad-smoke' | 'valid' = 'missing-arch';
    let claimsPaused = false;
    let exitedCode: number | null = null;
    let busyCount = 1;
    let clock = 1_000_000;

    const updater = mod.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.720',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      now: () => clock,
      isIdle: () => busyCount === 0,
      pauseClaims: () => {
        claimsPaused = true;
      },
      resumeClaims: () => {
        claimsPaused = false;
      },
      exitForSwap: (code: number) => {
        exitedCode = code;
      },
      fetchImpl: async (input) => {
        const url = String(input);
        const key = runnerPlatformKey(process.platform, process.arch);
        if (url.endsWith('/runner-latest.json')) {
          if (mode === 'missing-arch') {
            return new Response(JSON.stringify({ version: '0.1.725', files: {} }), { status: 200 });
          }
          if (mode === 'bad-sha') {
            return new Response(
              JSON.stringify({
                version: '0.1.725',
                files: {
                  [key]: {
                    name: 'cairn-runner-0.1.725.tar.gz',
                    size: goodMeta.size,
                    sha256: 'f'.repeat(64),
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (mode === 'bad-smoke') {
            return new Response(
              JSON.stringify({
                version: '0.1.725',
                files: {
                  [key]: {
                    name: 'cairn-runner-0.1.725.tar.gz',
                    size: badSmokeMeta.size,
                    sha256: badSmokeMeta.sha256,
                  },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              version: '0.1.726',
              files: {
                [key]: {
                  name: 'cairn-runner-0.1.726.tar.gz',
                  size: goodMeta.size,
                  sha256: goodMeta.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (mode === 'bad-smoke') return new Response(readFileSync(badSmokeTar), { status: 200 });
        return new Response(readFileSync(goodTar), { status: 200 });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });

    await updater.notifyUpdateAvailable('0.1.725');
    expect(updater.report().reason).toBe('no-asset');
    expect(claimsPaused).toBe(false);

    mode = 'bad-sha';
    clock += 31 * 60_000;
    await updater.notifyUpdateAvailable('0.1.725');
    expect(updater.report().reason).toBe('checksum-mismatch');
    expect(claimsPaused).toBe(false);

    mode = 'bad-smoke';
    clock += 31 * 60_000;
    await updater.notifyUpdateAvailable('0.1.725');
    expect(updater.report().reason).toBe('smoke-failed');
    expect(claimsPaused).toBe(false);

    mode = 'valid';
    await updater.notifyUpdateAvailable('0.1.726');
    expect(updater.report().state).toBe('waiting-idle');
    expect(claimsPaused).toBe(true);
    expect(exitedCode).toBeNull();

    busyCount = 0;
    await updater.tickDrain();
    expect(exitedCode).toBe(75);
    expect(mod.readSelfUpdateState(home).pending).toBe('0.1.726');

    expect(
      isRunnerWorkIdle({
        inFlightSteps: 0,
        pendingUploads: [
          { state: 'awaiting-upload', stepId: 'exhausted' },
          { state: 'running', stepId: 'ignore-me' },
        ],
        strandedAttempts: new Map([['exhausted', 41]]),
        maxStrandedAttempts: 40,
        activeAntigravityVerifies: 0,
        activeComputerCalls: 0,
        activeScreens: 0,
      }),
    ).toBe(true);

    expect(
      isRunnerWorkIdle({
        inFlightSteps: 0,
        pendingUploads: [],
        strandedAttempts: new Map(),
        maxStrandedAttempts: 40,
        activeAntigravityVerifies: 0,
        activeComputerCalls: 1,
        activeScreens: 0,
      }),
    ).toBe(false);
  });

  test('thin launcher hot-swaps on exit 75, confirms probation, rolls back crash, and forwards SIGTERM cleanly', async () => {
    const su = await import('../src/self-update.js');
    const boot = await import('../src/self-update-bootstrap.js');
    const home = makeTestTempDir('cairn-su-boot-');
    tempDirs.push(home);
    const paths = su.selfUpdatePaths(home);

    const baseEntry = join(home, 'base-cli.mjs');
    const traceFile = join(home, 'trace.log');
    const makeSlotScript = (
      version: string,
      behavior: 'swap-to-good' | 'confirm' | 'crash' | 'wait-term',
    ) => `
      import { appendFileSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const home = process.env.CAIRN_HOME;
      const attempt = process.env.CAIRN_SELF_UPDATE_ATTEMPT || '';
      appendFileSync(${JSON.stringify(traceFile)}, '${version}:${behavior}:' + attempt + '\\n');
      if ('${behavior}' === 'swap-to-good') {
        const sPath = join(home, 'self-update', 'state.json');
        const st = JSON.parse(readFileSync(sPath, 'utf8'));
        st.pending = '0.1.725';
        writeFileSync(sPath, JSON.stringify(st));
        process.exit(75);
      }
      if ('${behavior}' === 'confirm') {
        const hPath = join(home, 'self-update', 'healthy.json');
        writeFileSync(hPath, JSON.stringify({ attemptId: attempt, version: '${version}', status: 'booted', at: Date.now() }));
        writeFileSync(hPath, JSON.stringify({ attemptId: attempt, version: '${version}', status: 'confirmed', at: Date.now() }));
        if (process.env.CAIRN_TEST_CRASH_ON_CONFIRM === '1') process.exit(0);
        setTimeout(() => process.exit(0), 150);
      }
      if ('${behavior}' === 'crash') {
        process.exit(1);
      }
      if ('${behavior}' === 'wait-term') {
        process.on('SIGTERM', () => {
          appendFileSync(${JSON.stringify(traceFile)}, '${version}:sigterm\\n');
          process.exit(0);
        });
        setInterval(() => {}, 1000);
      }
    `;

    writeFileSync(baseEntry, makeSlotScript('0.1.720', 'swap-to-good'));
    mkdirSync(join(paths.versionsDir, '0.1.725', 'dist'), { recursive: true });
    writeFileSync(
      join(paths.versionsDir, '0.1.725', 'dist', 'cli.mjs'),
      makeSlotScript('0.1.725', 'confirm'),
    );
    writeSelfUpdateState(home, {
      activeVersion: null,
      previousVersion: null,
      pending: null,
      blocked: {},
      failures: {},
      notice: null,
    });

    const code1 = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.720',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });
    expect(code1).toBe(0);
    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.725');
    expect(su.readSelfUpdateState(home).pending).toBeNull();

    // Crash on bad pending 0.1.726 rolls back cleanly to 0.1.725 and blocks 0.1.726
    mkdirSync(join(paths.versionsDir, '0.1.726', 'dist'), { recursive: true });
    writeFileSync(
      join(paths.versionsDir, '0.1.726', 'dist', 'cli.mjs'),
      makeSlotScript('0.1.726', 'crash'),
    );
    writeFileSync(
      join(paths.versionsDir, '0.1.725', 'dist', 'cli.mjs'),
      makeSlotScript('0.1.725', 'confirm'),
    );
    writeSelfUpdateState(home, {
      activeVersion: '0.1.725',
      previousVersion: '0.1.720',
      pending: '0.1.726',
      blocked: {},
      failures: {},
      notice: null,
    });
    const code2 = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.720',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });
    expect(code2).toBe(0);
    const rolledState = su.readSelfUpdateState(home);
    expect(rolledState.activeVersion).toBe('0.1.725');
    expect(rolledState.pending).toBeNull();
    expect(rolledState.blocked['0.1.726']).toBeUndefined();
    expect(rolledState.failures['0.1.726']?.count).toBe(1);
    expect(rolledState.notice?.failedVersion).toBe('0.1.726');
    expect(rolledState.notice?.restoredVersion).toBe('0.1.725');
    const trace = readFileSync(traceFile, 'utf8');
    expect(trace).toContain('0.1.726:crash:');
    expect(trace).toContain('0.1.725:confirm:');

    let fakeTime = 1_000_000;
    let exitedOnOutage: number | null = null;
    const outageUpdater = su.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.725',
      scriptPath: join(paths.versionsDir, '0.1.725', 'dist', 'cli.mjs'),
      install: { supported: true, reason: null },
      attemptId: 'att-outage',
      now: () => fakeTime,
      probationMs: 30_000,
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: (code) => {
        exitedOnOutage = code;
      },
    });
    outageUpdater.markBooted();
    fakeTime += 45_000;
    outageUpdater.recordPresenceResult(false);
    expect(su.readHealthyRecord(home)?.status).toBe('booted');
    expect(exitedOnOutage).toBeNull();
    outageUpdater.recordPresenceResult(true);
    fakeTime += 31_000;
    outageUpdater.recordPresenceResult(true);
    expect(su.readHealthyRecord(home)?.status).toBe('confirmed');

    writeSelfUpdateState(home, {
      activeVersion: '0.1.999-missing',
      previousVersion: null,
      pending: null,
      blocked: {},
      failures: {},
      notice: null,
    });
    writeFileSync(baseEntry, makeSlotScript('0.1.720', 'confirm'));
    const fallbackCode = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.720',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });
    expect(fallbackCode).toBe(0);
    expect(su.readSelfUpdateState(home).activeVersion).toBeNull();

    writeSelfUpdateState(home, {
      activeVersion: null,
      previousVersion: null,
      pending: '0.1.728',
      blocked: {},
      failures: {},
      notice: null,
    });
    mkdirSync(join(paths.versionsDir, '0.1.728', 'dist'), { recursive: true });
    writeFileSync(
      join(paths.versionsDir, '0.1.728', 'dist', 'cli.mjs'),
      makeSlotScript('0.1.728', 'wait-term'),
    );
    const termPromise = boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.720',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
    });
    await new Promise((r) => setTimeout(r, 250));
    process.emit('SIGTERM');
    expect(await termPromise).toBe(0);
    expect(su.readSelfUpdateState(home).blocked['0.1.728']).toBeUndefined();
  });

  test('cancels swap on drain timeout without killing active work, rejects traversal/non-semver/unverified slots, and survives post-booted delay past preBootTimeoutMs', async () => {
    const su = await import('../src/self-update.js');
    const boot = await import('../src/self-update-bootstrap.js');
    const home = makeTestTempDir('cairn-su-hardening-');
    tempDirs.push(home);
    const paths = su.selfUpdatePaths(home);

    const escapeDir = makeTestTempDir('cairn-su-escape-');
    tempDirs.push(escapeDir);
    writeFileSync(join(escapeDir, 'payload.mjs'), 'console.log("pwn");\n');
    const escapeTar = join(home, 'escape.tar.gz');
    const tarPrefixArgs =
      process.platform === 'darwin' ? ['-s', '|^|../|'] : ['--transform', 's|^|../|'];
    execFileSync('tar', [...tarPrefixArgs, '-C', escapeDir, '-czf', escapeTar, 'payload.mjs']);
    const escapeBytes = readFileSync(escapeTar);
    const escapeSha = createHash('sha256').update(escapeBytes).digest('hex');

    let fetched = 0;
    let fakeNow = 5_000_000;
    let claimsPaused = false;
    let exited: number | null = null;
    const key = runnerPlatformKey(process.platform, process.arch);

    mkdirSync(join(paths.versionsDir, '0.1.810', 'dist'), { recursive: true });
    writeFileSync(join(paths.versionsDir, '0.1.810', 'dist', 'cli.mjs'), 'process.exit(99);\n');

    const pkgSrc = makeTestTempDir('cairn-su-good2-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.2.3"); process.exit(0); }\n',
    );
    const goodTar = join(home, 'good2.tar.gz');
    const goodMeta = createTarGz(pkgSrc, goodTar);

    const logs: string[] = [];
    let scenario: 'traversal' | 'unverified-slot-then-good' = 'traversal';
    const updater = su.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.800',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      now: () => fakeNow,
      drainCapMs: 1_000,
      isIdle: () => false,
      pauseClaims: () => {
        claimsPaused = true;
      },
      resumeClaims: () => {
        claimsPaused = false;
      },
      exitForSwap: (code) => {
        exited = code;
      },
      log: (line) => {
        logs.push(line);
      },
      fetchImpl: async (input) => {
        fetched += 1;
        const url = String(input);
        if (url.endsWith('/runner-latest.json')) {
          const ver = scenario === 'traversal' ? '0.1.809' : '0.1.810';
          const meta =
            scenario === 'traversal'
              ? {
                  size: escapeBytes.byteLength,
                  sha256: escapeSha,
                  name: 'cairn-runner-0.1.809.tar.gz',
                }
              : {
                  size: goodMeta.size,
                  sha256: goodMeta.sha256,
                  name: 'cairn-runner-0.1.810.tar.gz',
                };
          return new Response(JSON.stringify({ version: ver, files: { [key]: meta } }), {
            status: 200,
          });
        }
        return new Response(scenario === 'traversal' ? escapeBytes : readFileSync(goodTar), {
          status: 200,
        });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });

    await updater.notifyUpdateAvailable('../evil');
    expect(fetched).toBe(0);

    await updater.notifyUpdateAvailable('0.1.809');
    expect(updater.report().state).toBe('failed');
    expect(
      logs.some(
        (line) =>
          line.includes('unsafe archive entry path') || line.includes('escapes destination'),
      ),
    ).toBe(true);
    expect(claimsPaused).toBe(false);

    scenario = 'unverified-slot-then-good';
    await updater.notifyUpdateAvailable('0.1.810');
    expect(updater.report().state).toBe('waiting-idle');
    expect(claimsPaused).toBe(true);
    expect(existsSync(join(paths.versionsDir, '0.1.810', '.verified.json'))).toBe(true);

    fakeNow += 2_000;
    await updater.tickDrain();
    expect(exited).toBeNull();
    expect(claimsPaused).toBe(false);
    expect(updater.report().state).toBe('idle');
    updater.stop();

    const baseEntry = join(home, 'base-cli.mjs');
    writeFileSync(
      baseEntry,
      'if (process.argv.includes("--version")) process.exit(0);\nprocess.exit(0);\n',
    );
    mkdirSync(join(paths.versionsDir, '0.1.811', 'dist'), { recursive: true });
    writeFileSync(
      join(paths.versionsDir, '0.1.811', 'dist', 'cli.mjs'),
      `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const h = join(process.env.CAIRN_HOME, 'self-update', 'healthy.json');
        const id = process.env.CAIRN_SELF_UPDATE_ATTEMPT;
        writeFileSync(h, JSON.stringify({ attemptId: id, version: '0.1.811', status: 'booted', at: Date.now() }));
        setTimeout(() => {
          writeFileSync(h, JSON.stringify({ attemptId: id, version: '0.1.811', status: 'confirmed', at: Date.now() }));
          setTimeout(() => process.exit(0), 100);
        }, 1_100);
      `,
    );
    writeSelfUpdateState(home, {
      activeVersion: '0.1.800',
      previousVersion: null,
      pending: '0.1.811',
      blocked: {},
      failures: {},
      notice: null,
    });
    const slowBootCode = await boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.800',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      preBootTimeoutMs: 600,
    });
    expect(slowBootCode).toBe(0);
    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.811');
  });

  test('stages the manifest version when the server target lags it', async () => {
    const mod = await import('../src/self-update.js');
    expect(mod.RUNNER_SELF_UPDATE_DOWNLOAD_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
    const home = makeTestTempDir('cairn-su-ahead-');
    tempDirs.push(home);
    const pkgSrc = makeTestTempDir('cairn-su-ahead-pkg-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.1.955"); process.exit(0); }\n',
    );
    const tar = join(home, 'runner.tar.gz');
    const meta = createTarGz(pkgSrc, tar);
    const updater = mod.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.942',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        const key = runnerPlatformKey(process.platform, process.arch);
        if (url.endsWith('/runner-latest.json')) {
          return new Response(
            JSON.stringify({
              version: '0.1.955',
              files: {
                [key]: {
                  name: 'cairn-runner-0.1.955.tar.gz',
                  size: meta.size,
                  sha256: meta.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(readFileSync(tar), { status: 200 });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });
    await updater.notifyUpdateAvailable('0.1.952');
    expect(updater.report().reason).not.toBe('no-asset');
    expect(updater.report().state).toBe('waiting-idle');
    expect(
      existsSync(join(mod.selfUpdatePaths(home).versionsDir, '0.1.955', '.verified.json')),
    ).toBe(true);
    updater.stop();
  });

  test('a feed that still lists the running release is asked again soon instead of reported as a failure', async () => {
    const mod = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-feed-behind-');
    tempDirs.push(home);
    const key = runnerPlatformKey(process.platform, process.arch);
    let clock = 1_000_000;
    let listed = '0.1.1578';
    let manifestReads = 0;
    const updater = mod.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.1578',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      now: () => clock,
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: () => {},
      fetchImpl: async (input) => {
        if (!String(input).endsWith('/runner-latest.json'))
          return new Response('', { status: 503 });
        manifestReads += 1;
        return new Response(
          JSON.stringify({
            version: listed,
            files: {
              [key]: { name: 'cairn-runner-0.1.1579.tar.gz', size: 1024, sha256: 'a'.repeat(64) },
            },
          }),
          { status: 200 },
        );
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });
    await updater.notifyUpdateAvailable('0.1.1579');
    expect(updater.report()).toEqual({ supported: true, state: 'idle' });
    await updater.notifyUpdateAvailable('0.1.1579');
    expect(manifestReads).toBe(1);
    listed = '0.1.1579';
    clock += mod.RUNNER_SELF_UPDATE_FEED_RETRY_MS;
    await updater.notifyUpdateAvailable('0.1.1579');
    expect(manifestReads).toBe(2);
    expect(updater.report().targetVersion).toBe('0.1.1579');
    updater.stop();
  });

  test('stages a release after a package-manager upgrade deleted the node directory the process resolved to', async () => {
    const mod = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-node-upgrade-');
    tempDirs.push(home);
    const pkgSrc = makeTestTempDir('cairn-su-node-upgrade-pkg-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.1.960"); process.exit(0); }\n',
    );
    const tar = join(home, 'runner.tar.gz');
    const meta = createTarGz(pkgSrc, tar);
    const stableLauncher = join(home, 'bin', 'node');
    mkdirSync(join(home, 'bin'), { recursive: true });
    symlinkSync(process.execPath, stableLauncher);
    const deletedKeg = join(home, 'Cellar', 'node', '1.0.0', 'bin', 'node');
    const realExecPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: deletedKeg, configurable: true });
    try {
      const updater = mod.createRunnerSelfUpdater({
        cairnHome: home,
        currentVersion: '0.1.942',
        scriptPath: join(home, 'base', 'cli.mjs'),
        install: { supported: true, reason: null },
        isIdle: () => false,
        pauseClaims: () => {},
        resumeClaims: () => {},
        exitForSwap: () => {},
        fetchImpl: async (input) => {
          const url = String(input);
          const key = runnerPlatformKey(process.platform, process.arch);
          if (url.endsWith('/runner-latest.json')) {
            return new Response(
              JSON.stringify({
                version: '0.1.960',
                files: {
                  [key]: {
                    name: 'cairn-runner-0.1.960.tar.gz',
                    size: meta.size,
                    sha256: meta.sha256,
                  },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(readFileSync(tar), { status: 200 });
        },
        env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
      });
      await updater.notifyUpdateAvailable('0.1.960');
      expect(updater.report().state).toBe('waiting-idle');
      updater.stop();
    } finally {
      Object.defineProperty(process, 'execPath', { value: realExecPath, configurable: true });
    }
  });

  test('a runner that self-updated an hour ago stages the next release as soon as it is offered', async () => {
    const su = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-recent-update-');
    tempDirs.push(home);
    const pkgSrc = makeTestTempDir('cairn-su-recent-update-pkg-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.2.1"); process.exit(0); }\n',
    );
    const tar = join(home, 'runner-recent-update.tar.gz');
    const meta = createTarGz(pkgSrc, tar);

    const fakeNow = 1_700_000_000_000;
    mkdirSync(su.selfUpdatePaths(home).root, { recursive: true });
    writeFileSync(
      su.selfUpdatePaths(home).stateFile,
      JSON.stringify({
        activeVersion: '0.1.9',
        previousVersion: null,
        pending: null,
        blocked: {},
        failures: {},
        notice: null,
        lastAutoUpdatedAt: fakeNow - 60 * 60_000,
      }),
    );

    let fetchCount = 0;
    const updater = su.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.9',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      attemptId: 'att-recent-update',
      now: () => fakeNow,
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: () => {},
      fetchImpl: async (input) => {
        fetchCount += 1;
        const url = String(input);
        const key = runnerPlatformKey(process.platform, process.arch);
        if (url.endsWith('/runner-latest.json')) {
          return new Response(
            JSON.stringify({
              version: '0.2.1',
              files: {
                [key]: {
                  name: 'cairn-runner-0.2.1.tar.gz',
                  size: meta.size,
                  sha256: meta.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(readFileSync(tar), { status: 200 });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });

    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.9');
    await updater.notifyUpdateAvailable('0.2.1');
    expect(fetchCount).toBeGreaterThan(0);
    expect(updater.report().state).toBe('waiting-idle');
    expect(existsSync(join(su.selfUpdatePaths(home).versionsDir, '0.2.1', '.verified.json'))).toBe(
      true,
    );
    updater.stop();
  });

  test('escapes 0.2.0-hot.* stamp toward 0.1.x release and preserves 0.1.x active slot in syncBaseBinaryOverride', async () => {
    const su = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-hot-escape-');
    tempDirs.push(home);

    const pkgSrc = makeTestTempDir('cairn-su-hot-escape-pkg-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.1.1306"); process.exit(0); }\n',
    );
    const tar = join(home, 'runner-0.1.1306.tar.gz');
    const meta = createTarGz(pkgSrc, tar);

    let exitedCode: number | null = null;
    const updater = su.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.2.0-hot.20261214171008.g915cb6f',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      attemptId: 'att-hot-escape',
      now: () => 1_700_000_000_000,
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: (code: number) => {
        exitedCode = code;
      },
      fetchImpl: async (input) => {
        const url = String(input);
        const key = runnerPlatformKey(process.platform, process.arch);
        if (url.endsWith('/runner-latest.json')) {
          return new Response(
            JSON.stringify({
              version: '0.1.1306',
              files: {
                [key]: {
                  name: 'cairn-runner-0.1.1306.tar.gz',
                  size: meta.size,
                  sha256: meta.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(readFileSync(tar), { status: 200 });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });

    await updater.notifyUpdateAvailable('0.1.1306');
    expect(updater.report().state).toBe('waiting-idle');
    await updater.tickDrain();
    expect(exitedCode).toBe(75);
    expect(su.readSelfUpdateState(home).pending).toBe('0.1.1306');
    updater.stop();

    writeSelfUpdateState(home, {
      activeVersion: '0.1.1306',
      previousVersion: null,
      pending: null,
      blocked: {},
      failures: {},
      notice: null,
    });
    const synced = su.syncBaseBinaryOverride(home, '0.2.0-hot.20261214171008.g915cb6f');
    expect(synced.activeVersion).toBe('0.1.1306');
  });
});
