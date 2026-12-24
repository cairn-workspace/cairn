import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runnerPlatformKey } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const nodeBinary = vi.hoisted(() => ({ missing: false }));
vi.mock('@cairn/shared/node-exec-path', () => ({
  nodeExecPath: () => (nodeBinary.missing ? '/nonexistent/cairn-test/node' : process.execPath),
}));

const tempDirs: string[] = [];
afterEach(() => {
  nodeBinary.missing = false;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CONFIRM_THEN_EXIT = (delayMs: number) => `
  import { writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  const h = join(process.env.CAIRN_HOME, 'self-update', 'healthy.json');
  const id = process.env.CAIRN_SELF_UPDATE_ATTEMPT;
  setTimeout(() => {
    for (const status of ['booted', 'confirmed']) {
      writeFileSync(h, JSON.stringify({ attemptId: id, version: process.env.CAIRN_SELF_UPDATE_TARGET, status, at: Date.now() }));
    }
  }, ${delayMs});
  setTimeout(() => process.exit(0), ${delayMs + 800});
`;
const CRASH = 'process.exit(3);\n';

async function setup() {
  const su = await import('../src/self-update.js');
  const suState = await import('../src/self-update/state.js');
  const boot = await import('../src/self-update-bootstrap.js');
  const home = makeTestTempDir('cairn-su-robust-');
  tempDirs.push(home);
  const { versionsDir } = su.selfUpdatePaths(home);
  mkdirSync(versionsDir, { recursive: true });
  const baseEntry = join(home, 'base-cli.mjs');
  writeFileSync(baseEntry, 'process.exit(0);\n');
  const writeSlot = (version: string, script: string) => {
    mkdirSync(join(versionsDir, version, 'dist'), { recursive: true });
    writeFileSync(join(versionsDir, version, 'dist', 'cli.mjs'), script);
  };
  const seed = (patch: Partial<ReturnType<typeof suState.emptySelfUpdateState>>) =>
    suState.writeSelfUpdateState(home, { ...suState.emptySelfUpdateState(), ...patch });
  const run = (extra: Partial<Parameters<typeof boot.runSelfUpdateBootstrap>[0]> = {}) =>
    boot.runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.1.900',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      ...extra,
    });
  return { su, home, versionsDir, writeSlot, seed, run };
}

describe('self-update: node binary missing at spawn (F1)', () => {
  test('keeps the pending version, never blocks it, and launches it once node is back', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.901', CONFIRM_THEN_EXIT(100));
    seed({ pending: '0.1.901' });
    nodeBinary.missing = true;
    const sleeps: number[] = [];

    const code = await run({
      sleep: async (ms) => {
        sleeps.push(ms);
        nodeBinary.missing = false;
      },
    });

    const after = su.readSelfUpdateState(home);
    expect(code).toBe(0);
    expect(sleeps).toHaveLength(1);
    expect(after.activeVersion).toBe('0.1.901');
    expect(after.blocked).toEqual({});
    expect(after.failures).toEqual({});
    expect(after.notice).toBeNull();
  });
});

function createTarGz(sourceDir: string, outPath: string) {
  execFileSync('tar', ['-C', sourceDir, '-czf', outPath, '.']);
  const bytes = readFileSync(outPath);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('self-update: staging resolves a different version than the one offered (F2)', () => {
  test('a resolved version that failed earlier is neither staged nor swapped to', async () => {
    const { su, home, seed } = await setup();
    const pkg = makeTestTempDir('cairn-su-robust-pkg-');
    tempDirs.push(pkg);
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'cli.mjs'), 'process.exit(0);\n');
    const archive = createTarGz(pkg, join(home, 'r.tar.gz'));
    seed({
      activeVersion: '0.1.900',
      blocked: { '0.1.902': { at: 1, reason: 'exited with code 1 before confirmation' } },
      failures: { '0.1.902': { count: 2, at: 1, retryAt: 1, reason: 'x' } },
      notice: { failedVersion: '0.1.902', restoredVersion: '0.1.900', reason: 'x', at: 1 },
    });
    const key = runnerPlatformKey(process.platform, process.arch);
    const exits: number[] = [];
    const updater = su.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.900',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: (code) => exits.push(code),
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/runner-latest.json')) {
          return new Response(
            JSON.stringify({
              version: '0.1.902',
              files: {
                [key]: {
                  name: 'cairn-runner-0.1.902.tar.gz',
                  size: archive.bytes.byteLength,
                  sha256: archive.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/cairn-runner-0.1.902.tar.gz')) {
          return new Response(archive.bytes, { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    });

    await updater.notifyUpdateAvailable('0.1.903');
    await updater.tickDrain();
    updater.stop();

    expect(exits).toEqual([]);
    expect(su.readSelfUpdateState(home).pending).toBeNull();
    expect(updater.report().state).not.toBe('waiting-idle');
  });
});

describe('self-update: pre-boot deadline (F3)', () => {
  test('a wall-clock jump after the spawn does not kill a healthy child or fail its version', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.911', CONFIRM_THEN_EXIT(1200));
    seed({ pending: '0.1.911' });
    let wall = 1_000_000;
    let calls = 0;

    const code = await run({
      now: () => {
        calls += 1;
        if (calls > 3) wall += 120_000;
        return wall;
      },
    });

    const after = su.readSelfUpdateState(home);
    expect(code).toBe(0);
    expect(after.activeVersion).toBe('0.1.911');
    expect(after.failures).toEqual({});
  });

  test('time the bootstrap itself did not observe (sleep, stall) does not count toward the deadline', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.912', CONFIRM_THEN_EXIT(1200));
    seed({ pending: '0.1.912' });
    let mono = 0;
    let ticks = 0;

    const code = await run({
      monotonicNow: () => {
        ticks += 1;
        mono += ticks === 3 ? 600_000 : 250;
        return mono;
      },
    });

    expect(code).toBe(0);
    expect(su.readSelfUpdateState(home).activeVersion).toBe('0.1.912');
  });

  test('a child that really ran for the whole deadline without booting is still failed', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.913', 'setInterval(() => {}, 1000);\n');
    seed({ pending: '0.1.913' });

    await run({ preBootTimeoutMs: 800 });

    const after = su.readSelfUpdateState(home);
    expect(after.failures['0.1.913']?.reason).toBe('timed out before startup check passed');
    expect(after.pending).toBeNull();
  });
});

describe('self-update: repeated failures block, one-off failures expire (F4)', () => {
  test('the first failed attempt is recorded and retried later; the second blocks the version', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.921', CRASH);
    seed({ pending: '0.1.921' });
    let wall = 5_000_000;

    await run({ now: () => wall });
    const first = su.readSelfUpdateState(home);
    expect(first.blocked).toEqual({});
    expect(first.failures['0.1.921']).toMatchObject({
      count: 1,
      reason: 'exited with code 3 before confirmation',
    });
    expect(
      su.idleRunnerAutoUpdateReport(home, { supported: true, reason: null }, wall),
    ).toMatchObject({
      state: 'rolled-back',
      failedVersion: '0.1.921',
    });

    wall = first.failures['0.1.921']!.retryAt + 1;
    expect(su.idleRunnerAutoUpdateReport(home, { supported: true, reason: null }, wall)).toEqual({
      supported: true,
      state: 'idle',
    });

    su.updateSelfUpdateState(home, (current) => ({ ...current, pending: '0.1.921' }));
    await run({ now: () => wall });
    const second = su.readSelfUpdateState(home);
    expect(second.failures['0.1.921']?.count).toBe(2);
    expect(second.blocked['0.1.921']).toBeDefined();
  });

  test('a child killed by a signal is a counted failure of that attempt, not an instant block', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.922', "process.kill(process.pid, 'SIGKILL');\n");
    seed({ pending: '0.1.922' });

    await run();

    const after = su.readSelfUpdateState(home);
    expect(after.blocked).toEqual({});
    expect(after.failures['0.1.922']?.reason).toBe('killed by SIGKILL before confirmation');
  });

  test('confirming a newer version clears the failure history of older ones', async () => {
    const { su, home, writeSlot, seed, run } = await setup();
    writeSlot('0.1.932', CONFIRM_THEN_EXIT(100));
    seed({
      pending: '0.1.932',
      activeVersion: '0.1.930',
      blocked: { '0.1.931': { at: 1, reason: 'x' } },
      failures: { '0.1.931': { count: 2, at: 1, retryAt: 2, reason: 'x' } },
    });

    await run();

    const after = su.readSelfUpdateState(home);
    expect(after.activeVersion).toBe('0.1.932');
    expect(after.blocked).toEqual({});
    expect(after.failures).toEqual({});
  });

  test('an offer for a version inside its retry window fetches nothing; after the window it does', async () => {
    const { su, home, seed } = await setup();
    seed({
      activeVersion: '0.1.900',
      failures: { '0.1.941': { count: 1, at: 1_000, retryAt: 2_000, reason: 'x' } },
    });
    let clock = 1_500;
    let fetches = 0;
    const updater = su.createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.900',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      now: () => clock,
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: () => {},
      fetchImpl: async () => {
        fetches += 1;
        return new Response(null, { status: 500 });
      },
    });

    await updater.notifyUpdateAvailable('0.1.941');
    expect(fetches).toBe(0);
    clock = 2_001;
    await updater.notifyUpdateAvailable('0.1.941');
    expect(fetches).toBe(1);
    updater.stop();
  });
});

describe('self-update: state.json is changed under one lock (F5)', () => {
  test('two processes doing read-modify-write never lose each other’s fields', async () => {
    const su = await import('../src/self-update.js');
    const home = makeTestTempDir('cairn-su-robust-lock-');
    tempDirs.push(home);
    const worker = join(home, 'writer.mts');
    const selfUpdateUrl = new URL('../src/self-update.ts', import.meta.url).href;
    writeFileSync(
      worker,
      `
      const su = await import(${JSON.stringify(selfUpdateUrl)});
      const [home, who, n] = process.argv.slice(2);
      for (let i = 1; i <= Number(n); i++) {
        su.updateSelfUpdateState(home, (s) => who === 'A' ? { ...s, pending: 'A-' + i } : { ...s, activeVersion: 'B-' + i });
      }
      `,
    );
    const runWriter = (who: string) =>
      new Promise<void>((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, ['--import', 'tsx', worker, home, who, '1500'], {
          stdio: 'inherit',
          cwd: join(import.meta.dirname, '..'),
        });
        child.on('exit', (code) =>
          code === 0 ? resolveRun() : rejectRun(new Error(`writer ${who} exit ${code}`)),
        );
      });

    await Promise.all([runWriter('A'), runWriter('B')]);

    const final = su.readSelfUpdateState(home);
    expect(final.pending).toBe('A-1500');
    expect(final.activeVersion).toBe('B-1500');
  }, 60_000);
});
