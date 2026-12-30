import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OarStreamRecordPart } from '@cairn/oar-runtime';
import { runnerPlatformKey } from '@cairn/shared';
import { afterAll, afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  ProcessTree,
  SESSION_TREE_ENV,
  StepReaper,
  type TreeMarker,
} from '../src/machine/process-tree.js';
import { createOarLifecycleStore } from '../src/runtime/oar/lifecycle-store.js';
import {
  type OarBufferedRecord,
  OarWorkerLifecycle,
  type WorkerPersistedState,
  type WorkerSessionHandle,
} from '../src/runtime/oar/worker-lifecycle.js';
import { runSelfUpdateBootstrap } from '../src/updater/bootstrap.js';
import {
  createRunnerSelfUpdater,
  readHealthyRecord,
  readSelfUpdateState,
  SELF_UPDATE_EXIT_CODE,
  selfUpdatePaths,
} from '../src/updater/index.js';
import { writeSelfUpdateState } from '../src/updater/state.js';

const dirs: string[] = [];
function tempHome(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const daemonRoot = fileURLToPath(new URL('..', import.meta.url));
const daemonBuildCacheDirs: string[] = [];
const daemonBuilds = new Map<string, Promise<{ readonly dir: string; readonly entry: string }>>();

function buildDaemonCliForTest(
  version: string,
): Promise<{ readonly dir: string; readonly entry: string }> {
  let build = daemonBuilds.get(version);
  if (build === undefined) {
    build = (async () => {
      const outRoot = mkdtempSync(
        join(tmpdir(), `oar-daemon-build-${version.replaceAll('.', '-')}-`),
      );
      onTestFinished(() => {
        rmSync(outRoot, { recursive: true, force: true });
      });
      const outDir = join(outRoot, 'dist');
      execFileSync(process.execPath, ['build.mjs'], {
        cwd: daemonRoot,
        env: {
          ...process.env,
          CAIRN_BUILD_VERSION: version,
          CAIRN_DAEMON_BUILD_OUTDIR: outDir,
        },
        stdio: 'pipe',
      });
      const cacheRoot = makeTestTempDir(`oar-daemon-built-${version.replaceAll('.', '-')}-`);
      daemonBuildCacheDirs.push(cacheRoot);
      mkdirSync(join(cacheRoot, 'dist'), { recursive: true });
      copyFileSync(join(outDir, 'cli.mjs'), join(cacheRoot, 'dist', 'cli.mjs'));
      copyFileSync(join(daemonRoot, 'package.json'), join(cacheRoot, 'package.json'));
      return { dir: cacheRoot, entry: join(cacheRoot, 'dist', 'cli.mjs') };
    })();
    daemonBuilds.set(version, build);
  }
  return build;
}

afterAll(() => {
  for (const dir of daemonBuildCacheDirs.splice(0)) releaseTestTempDir(dir);
});

function createTarGz(sourceDir: string, outPath: string): { sha256: string; size: number } {
  execFileSync('tar', ['-C', sourceDir, '-czf', outPath, '.']);
  const bytes = readFileSync(outPath);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function livePidsUnder(dir: string): number[] {
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cwd = readlinkSync(`/proc/${name}/cwd`).replace(/ \(deleted\)$/, '');
      if (cwd === dir || cwd.startsWith(`${dir}/`)) pids.push(pid);
    } catch {
      // Process exited between listing and reading.
    }
  }
  return pids;
}

/** A real detached native session tree with a descendant, both carrying a reaper marker. */
async function spawnNativeTree(
  home: string,
  marker: TreeMarker,
): Promise<{ rootPid: number; childPid: number }> {
  const rootMarker = join(home, `root-${marker.value}.pid`);
  const childMarker = join(home, `child-${marker.value}.pid`);
  const script = `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      env: { ...process.env, ${marker.env}: ${JSON.stringify(marker.value)} },
    });
    writeFileSync(${JSON.stringify(rootMarker)}, String(process.pid));
    writeFileSync(${JSON.stringify(childMarker)}, String(child.pid));
    setInterval(() => {}, 1000);
  `;
  spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: home,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, [marker.env]: marker.value },
  });
  const deadline = Date.now() + 8_000;
  while (!existsSync(childMarker)) {
    if (Date.now() > deadline) throw new Error('native tree never became ready');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    rootPid: Number(readFileSync(rootMarker, 'utf8')),
    childPid: Number(readFileSync(childMarker, 'utf8')),
  };
}

function part(at: number): OarStreamRecordPart {
  return { at, kind: 'assistant', payload: { text: `tick-${at}` } };
}

function bufferedRecord(oarSeq: number, globalSeq: number, at: number): OarBufferedRecord {
  return { ...part(at), runEpoch: 1, oarSeq, globalSeq };
}

describe('T2.1 — daemon self-update drains a live OAR session', () => {
  test('update waits for an active session, drains with durable identity, leaves zero orphans, and resumes post-restart', async () => {
    const home = tempHome('oar-selfupdate-drain-');
    const lifecycleDir = join(home, 'oar', 'lifecycle');
    const store = createOarLifecycleStore(home);

    // A valid staged release so notifyUpdateAvailable really enters the drain path.
    const pkgSrc = tempHome('oar-selfupdate-pkg-');
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.3.0"); process.exit(0); }\n',
    );
    const archive = join(home, 'runner.tar.gz');
    const meta = createTarGz(pkgSrc, archive);
    writeSelfUpdateState(home, {
      activeVersion: '0.2.3',
      previousVersion: null,
      pending: null,
      blocked: {},
      failures: {},
      notice: null,
    });

    const marker: TreeMarker = { env: SESSION_TREE_ENV, value: 'oar-drain-native-1' };
    const tree = await spawnNativeTree(home, marker);
    expect(alive(tree.rootPid)).toBe(true);
    expect(alive(tree.childPid)).toBe(true);
    expect(livePidsUnder(home).length).toBeGreaterThanOrEqual(2);

    let disposeCalls = 0;
    let cleanupCalls = 0;
    const handle: WorkerSessionHandle = {
      nativeSessionId: 'native-drain-1',
      async dispose() {
        disposeCalls += 1;
      },
    };
    const persisted: WorkerPersistedState[] = [];
    const lifecycle = new OarWorkerLifecycle({
      sessionId: 'oar-drain-1',
      handle,
      unackedBuffer: [bufferedRecord(0, 1, 11), bufferedRecord(1, 2, 12)],
      lastAckedGlobalSeq: 0,
      cleanupDescendants: async () => {
        cleanupCalls += 1;
        await new ProcessTree(tree.rootPid, marker, 100).kill();
      },
      reopen: () => ({ nativeSessionId: 'native-drain-1', dispose: async () => {} }),
      persist: (state) => {
        persisted.push(state);
        store.persist(state);
      },
    });

    // Enqueue a fresh frame and ack one watermark; one frame stays unacked on purpose.
    const assigned = lifecycle.enqueue([part(13)]);
    expect(assigned.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [1, 2, 3],
    ]);
    lifecycle.ack(2);
    expect(lifecycle.unackedBuffer.map((record) => record.globalSeq)).toEqual([3]);

    let clock = 1_000_000;
    let claimsPaused = false;
    let exitCode: number | null = null;
    const updater = createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.2.3',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      now: () => clock,
      // An active OAR session is never idle, even if no legacy step is in flight.
      isIdle: () => lifecycle.phase === 'disposed',
      pauseClaims: () => {
        claimsPaused = true;
      },
      resumeClaims: () => {
        claimsPaused = false;
      },
      exitForSwap: (code) => {
        exitCode = code;
      },
      drainCapMs: 10 * 60_000,
      fetchImpl: async (input) => {
        const url = String(input);
        const key = runnerPlatformKey(process.platform, process.arch);
        if (url.endsWith('/runner-latest.json')) {
          return new Response(
            JSON.stringify({
              version: '0.3.0',
              files: {
                [key]: {
                  name: 'cairn-runner-0.3.0.tar.gz',
                  size: meta.size,
                  sha256: meta.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(readFileSync(archive), { status: 200 });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });

    await updater.notifyUpdateAvailable('0.3.0');
    expect(updater.report().state).toBe('waiting-idle');
    expect(claimsPaused).toBe(true);
    expect(exitCode).toBeNull();
    expect(lifecycle.phase).toBe('active');

    // Ticking the drain while the session is active must never swap or kill the worker.
    for (let i = 0; i < 4; i += 1) {
      clock += 5_000;
      await updater.tickDrain();
      expect(exitCode).toBeNull();
      expect(updater.report().state).toBe('waiting-idle');
      expect(claimsPaused).toBe(true);
      expect(disposeCalls).toBe(0);
      expect(lifecycle.nativeSessionId).toBe('native-drain-1');
      expect(lifecycle.runEpoch).toBe(1);
      expect(alive(tree.rootPid)).toBe(true);
      expect(alive(tree.childPid)).toBe(true);
    }

    // The drain disposes the live session and cleans its whole process tree.
    await lifecycle.drain();
    expect(lifecycle.phase).toBe('disposed');
    expect(disposeCalls).toBe(1);
    expect(cleanupCalls).toBe(1);
    expect(lifecycle.nativeSessionId).toBe('native-drain-1');
    expect(lifecycle.runEpoch).toBe(1);
    expect(alive(tree.rootPid)).toBe(false);
    expect(alive(tree.childPid)).toBe(false);
    expect(livePidsUnder(home)).toEqual([]);
    const settled = persisted.at(-1);
    expect(settled).toMatchObject({
      sessionId: 'oar-drain-1',
      nativeSessionId: 'native-drain-1',
      runEpoch: 1,
      lastAckedGlobalSeq: 2,
      phase: 'disposed',
      cleanupPending: false,
    });

    // Only now, with the OAR session drained, does the updater swap.
    await updater.tickDrain();
    expect(exitCode).toBe(SELF_UPDATE_EXIT_CODE);
    expect(readSelfUpdateState(home).pending).toBe('0.3.0');
    updater.stop();

    // Real bootstrap: exit 75 relaunches the staged slot and promotes it after probation.
    const baseEntry = join(home, 'base-cli.mjs');
    writeFileSync(baseEntry, 'process.exit(0);\n');
    const stagedEntry = join(selfUpdatePaths(home).versionsDir, '0.3.0', 'dist', 'cli.mjs');
    mkdirSync(join(selfUpdatePaths(home).versionsDir, '0.3.0', 'dist'), { recursive: true });
    writeFileSync(
      stagedEntry,
      `
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const home = process.env.CAIRN_HOME;
        const id = process.env.CAIRN_SELF_UPDATE_ATTEMPT;
        if (process.argv.includes('--version')) { console.log('0.3.0'); process.exit(0); }
        const path = join(home, 'self-update', 'healthy.json');
        writeFileSync(path, JSON.stringify({ attemptId: id, version: '0.3.0', status: 'confirmed', at: Date.now() }));
        process.exit(0);
      `,
    );
    const bootCode = await runSelfUpdateBootstrap({
      cairnHome: home,
      baseEntryPath: baseEntry,
      baseReleaseVersion: '0.2.3',
      argv: ['start', '--foreground'],
      env: { ...process.env, CAIRN_HOME: home },
      preBootTimeoutMs: 1_000,
    });
    expect(bootCode).toBe(0);
    expect(readSelfUpdateState(home)).toMatchObject({ activeVersion: '0.3.0', pending: null });

    // Post-restart: the durable snapshot is restored, a crash-mid-dispose tree is
    // reaped on re-entry, and resume preserves identity at the dispatched epoch.
    const snapshot = store.persistedStateFor('oar-drain-1');
    expect(snapshot).toMatchObject({
      sessionId: 'oar-drain-1',
      nativeSessionId: 'native-drain-1',
      runEpoch: 1,
      phase: 'disposed',
      cleanupPending: false,
    });
    const crashTree = await spawnNativeTree(home, {
      env: SESSION_TREE_ENV,
      value: 'oar-drain-native-2',
    });
    expect(alive(crashTree.rootPid)).toBe(true);
    let reentryCleanupCalls = 0;
    const restored = new OarWorkerLifecycle({
      sessionId: 'oar-drain-1',
      handle,
      initialState: snapshot?.phase,
      // The server dispatches the post-restart run at epoch 2; the Runner only adopts it and
      // starts that epoch's oarSeq at zero.
      initialEpoch: (snapshot?.runEpoch ?? 1) + 1,
      initialNativeSessionId: snapshot?.nativeSessionId,
      initialLastAckedGlobalSeq: snapshot?.lastAckedGlobalSeq,
      initialNextOarSeq: 0,
      unackedBuffer: [bufferedRecord(2, 3, 13)],
      reopen: () => ({ nativeSessionId: 'native-drain-1', dispose: async () => {} }),
      cleanupDescendants: async () => {
        reentryCleanupCalls += 1;
        const reaper = new StepReaper({ env: SESSION_TREE_ENV, value: 'oar-drain-native-2' }, 100);
        await reaper.reap();
      },
    });
    await restored.whenSettled();
    expect(reentryCleanupCalls).toBe(1);
    expect(alive(crashTree.rootPid)).toBe(false);
    expect(alive(crashTree.childPid)).toBe(false);
    expect(livePidsUnder(home)).toEqual([]);

    const resumed = await restored.resume();
    expect(resumed).toMatchObject({ runEpoch: 2, nativeSessionId: 'native-drain-1' });
    expect(resumed.replayed.map((record) => record.globalSeq)).toEqual([3]);
    const nextEpoch = restored.enqueue([part(14)]);
    expect(nextEpoch.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [2, 0, 4],
    ]);
    expect(lifecycleDir).toBe(join(home, 'oar', 'lifecycle'));
    expect(lifecycle.snapshot()).toMatchObject({
      nativeSessionId: 'native-drain-1',
      runEpoch: 1,
    });
  }, 30_000);
});

function requestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

/** The machine-wire surface a booting OAR runner needs, and nothing else. */
async function startOarOnlyMachineServer(
  opts: { readonly updateTargetVersion?: string; readonly holdStream?: boolean } = {},
): Promise<{
  readonly url: string;
  readonly presenceBodies: unknown[];
  readonly close: () => Promise<void>;
}> {
  const presenceBodies: unknown[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/api/machine/presence') {
        presenceBodies.push(JSON.parse(await requestBody(req)) as unknown);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            ...(opts.updateTargetVersion !== undefined
              ? { update: { targetVersion: opts.updateTargetVersion } }
              : {}),
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/machine/offline') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ applied: true }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/machine/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ type: 'hello', connectionId: `connection-${presenceBodies.length + 1}` })}\n\n`,
        );
        // Ending the stream makes the runner reconnect and send another hello/presence pair.
        if (opts.holdStream !== true) res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake server has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    presenceBodies,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function startRunnerUpdateFeed(input: {
  readonly version: string;
  readonly archive: string;
  readonly meta: { readonly sha256: string; readonly size: number };
}): Promise<{
  readonly url: string;
  readonly requests: string[];
  readonly close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const archiveBytes = readFileSync(input.archive);
  const artifactName = `cairn-runner-${input.version}.tar.gz`;
  const tag = `v${input.version}`;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname);
    if (req.method === 'GET' && url.pathname === '/download/runner-artifacts/runner-latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: input.version,
          tag,
          files: {
            [runnerPlatformKey(process.platform, process.arch)]: {
              name: artifactName,
              size: input.meta.size,
              sha256: input.meta.sha256,
            },
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/download/${tag}/${artifactName}`) {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(archiveBytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('update feed has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function packageBuiltRunner(input: {
  readonly home: string;
  readonly version: string;
  readonly builtEntry: string;
}): { readonly archive: string; readonly meta: { sha256: string; size: number } } {
  const pkgSrc = tempHome(`oar-selfupdate-realpkg-${input.version.replaceAll('.', '-')}-`);
  mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
  copyFileSync(input.builtEntry, join(pkgSrc, 'dist', 'cli.mjs'));
  copyFileSync(join(daemonRoot, 'package.json'), join(pkgSrc, 'package.json'));
  const archive = join(input.home, `runner-${input.version}.tar.gz`);
  return { archive, meta: createTarGz(pkgSrc, archive) };
}

describe('OAR runner self-update boot confirmation', () => {
  test('the real runner child boots a pending slot, confirms presence, and the bootstrap promotes it', async () => {
    const home = tempHome('oar-selfupdate-real-boot-');
    const version = '0.3.1';
    const { entry: builtEntry } = await buildDaemonCliForTest(version);
    const slotDist = join(selfUpdatePaths(home).versionsDir, version, 'dist');
    mkdirSync(slotDist, { recursive: true });
    copyFileSync(builtEntry, join(slotDist, 'cli.mjs'));
    copyFileSync(join(daemonRoot, 'package.json'), join(slotDist, '..', 'package.json'));
    writeSelfUpdateState(home, {
      activeVersion: '0.2.3',
      previousVersion: null,
      pending: version,
      blocked: {},
      failures: {},
      notice: null,
    });

    const server = await startOarOnlyMachineServer();
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl: server.url })}\n`,
    );
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CAIRN_HOME: home,
      CAIRN_RUNNER_RELEASE_VERSION: version,
      CAIRN_SELF_UPDATE_PROBATION_MS: '100',
      NODE_ENV: 'production',
    };
    delete childEnv.VITEST;
    delete childEnv.CAIRN_DESKTOP_BUNDLED;
    delete childEnv.CAIRN_DOCKER;
    delete childEnv.CAIRN_RUNNER_READ_ONLY;

    let stopEmitted = false;
    const stopBootstrap = () => {
      if (stopEmitted) return;
      stopEmitted = true;
      process.emit('SIGTERM');
    };
    try {
      const bootPromise = runSelfUpdateBootstrap({
        cairnHome: home,
        baseEntryPath: builtEntry,
        baseReleaseVersion: '0.2.3',
        argv: ['start', '--foreground', '--server', server.url],
        env: childEnv,
        preBootTimeoutMs: 60_000,
      });
      let bootedObserved = false;
      const deadline = Date.now() + 100_000;
      while (Date.now() < deadline && readSelfUpdateState(home).activeVersion !== version) {
        if (readHealthyRecord(home)?.status === 'booted') bootedObserved = true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      stopBootstrap();
      expect(await bootPromise).toBe(0);
      expect(bootedObserved).toBe(true);
      expect(readSelfUpdateState(home)).toMatchObject({ activeVersion: version, pending: null });
      expect(server.presenceBodies.length).toBeGreaterThan(0);
    } finally {
      stopBootstrap();
      await server.close();
    }
  }, 120_000);

  test('the foreground child exit path swaps 75 into the staged slot under the real bootstrap', async () => {
    const home = tempHome('oar-selfupdate-exit75-bootstrap-');
    const baseVersion = '0.2.3';
    const targetVersion = '0.3.1';
    const [baseBuild, targetBuild] = await Promise.all([
      buildDaemonCliForTest(baseVersion),
      buildDaemonCliForTest(targetVersion),
    ]);
    const packaged = packageBuiltRunner({
      home,
      version: targetVersion,
      builtEntry: targetBuild.entry,
    });
    const feed = await startRunnerUpdateFeed({
      version: targetVersion,
      archive: packaged.archive,
      meta: packaged.meta,
    });
    const server = await startOarOnlyMachineServer({
      updateTargetVersion: targetVersion,
      holdStream: true,
    });
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl: server.url })}\n`,
    );
    writeSelfUpdateState(home, {
      activeVersion: null,
      previousVersion: null,
      pending: null,
      blocked: {},
      failures: {},
      notice: null,
    });

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CAIRN_HOME: home,
      CAIRN_UPDATE_FEED_URL: feed.url,
      CAIRN_SELF_UPDATE_PROBATION_MS: '0',
      CAIRN_SELF_UPDATE_WRITABLE: '1',
      NODE_ENV: 'production',
    };
    delete childEnv.VITEST;
    delete childEnv.CAIRN_DESKTOP_BUNDLED;
    delete childEnv.CAIRN_DOCKER;
    delete childEnv.CAIRN_RUNNER_READ_ONLY;
    delete childEnv.CAIRN_RUNNER_RELEASE_VERSION;
    delete childEnv.CAIRN_SELF_UPDATE_ATTEMPT;
    delete childEnv.CAIRN_SELF_UPDATE_TARGET;
    delete childEnv.GIT_CONFIG_COUNT;

    let stopEmitted = false;
    const stopBootstrap = () => {
      if (stopEmitted) return;
      stopEmitted = true;
      process.emit('SIGTERM');
    };
    const releaseVersions = () =>
      server.presenceBodies.map(
        (body) =>
          (body as { capabilities?: { runnerReleaseVersion?: string } }).capabilities
            ?.runnerReleaseVersion,
      );
    try {
      const bootPromise = runSelfUpdateBootstrap({
        cairnHome: home,
        baseEntryPath: baseBuild.entry,
        baseReleaseVersion: baseVersion,
        argv: ['start', '--foreground', '--server', server.url],
        env: childEnv,
        preBootTimeoutMs: 60_000,
      });
      let pendingObserved = false;
      let targetBootedAfterPending = false;
      const deadline = Date.now() + 100_000;
      while (Date.now() < deadline && readSelfUpdateState(home).activeVersion !== targetVersion) {
        if (readSelfUpdateState(home).pending === targetVersion) pendingObserved = true;
        if (pendingObserved && releaseVersions().includes(targetVersion)) {
          targetBootedAfterPending = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      stopBootstrap();
      expect(await bootPromise).toBe(0);
      // Promotion can land between two polls; re-check once so a fast swap is still counted.
      if (pendingObserved && releaseVersions().includes(targetVersion)) {
        targetBootedAfterPending = true;
      }
      expect(pendingObserved).toBe(true);
      expect(targetBootedAfterPending).toBe(true);
      // The bootstrap relaunches a pending slot only when the foreground child exits with
      // SELF_UPDATE_EXIT_CODE (75); every other child exit returns or rolls the slot back.
      expect(releaseVersions()).toContain(baseVersion);
      expect(releaseVersions()).toContain(targetVersion);
      expect(readSelfUpdateState(home)).toMatchObject({
        activeVersion: targetVersion,
        pending: null,
      });
      expect(feed.requests).toContain('/download/runner-artifacts/runner-latest.json');
      expect(feed.requests).toContain(
        `/download/v${targetVersion}/cairn-runner-${targetVersion}.tar.gz`,
      );
    } finally {
      stopBootstrap();
      await server.close();
      await feed.close();
    }
  }, 120_000);
});
