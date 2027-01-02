import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type BootErrorPayload,
  type CommandResolution,
  createNodeSidecarAdapters,
  createSidecarLifecycleManager,
  ensureLocalRunnerEnrolled,
  probeRemoteHost,
  resolveNodeCommand,
  resolveSidecarPaths,
  type SidecarAdapters,
  type SidecarChildProcess,
  type SidecarClockAdapter,
  type SidecarFsAdapter,
  type SidecarHttpAdapter,
  type SidecarHttpResponse,
  type SidecarProcessAdapter,
  type SidecarSnapshot,
  spawnNodeProcess,
  waitForServerHealth,
} from '../src/node/client-host/sidecar.js';
import { pidAlive } from '../src/node/parent-watch.js';
import { HOME_IN_USE } from '../src/protocol/local-host.js';

interface FakeChildRecord {
  pid: number;
  spec: CommandResolution;
  signals: Array<NodeJS.Signals | number | undefined>;
  stdinClosed: boolean;
  exitCode: number | null;
  killed: boolean;
  ignoreTerm: boolean;
  triggerExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  process: SidecarChildProcess;
}

function createFakeChild(
  pid: number,
  spec: CommandResolution,
  options: { ignoreTerm?: boolean; initialExitCode?: number | null } = {},
): FakeChildRecord {
  const listeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  const record: FakeChildRecord = {
    pid,
    spec,
    signals: [],
    stdinClosed: false,
    exitCode: options.initialExitCode ?? null,
    killed: false,
    ignoreTerm: options.ignoreTerm ?? false,
    triggerExit(code, signal) {
      if (record.exitCode !== null) return;
      record.exitCode = code ?? 0;
      record.killed = true;
      for (const listener of listeners) listener(code, signal);
    },
    process: {
      get pid() {
        return record.pid;
      },
      get exitCode() {
        return record.exitCode;
      },
      get killed() {
        return record.killed;
      },
      kill(signal) {
        record.signals.push(signal);
        if (signal === 'SIGKILL' || !record.ignoreTerm) {
          record.triggerExit(0, typeof signal === 'string' ? signal : 'SIGTERM');
        }
        return true;
      },
      closeStdin() {
        record.stdinClosed = true;
      },
      onExit(cb) {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
      async waitForExit() {
        return;
      },
    },
  };
  return record;
}

function createMemoryFs(initial: Record<string, string> = {}): {
  fs: SidecarFsAdapter;
  files: Map<string, string>;
  dirs: Set<string>;
  privateWrites: string[];
} {
  const files = new Map<string, string>(Object.entries(initial));
  const dirs = new Set<string>();
  const privateWrites: string[] = [];
  const fs: SidecarFsAdapter = {
    exists(filePath) {
      return files.has(filePath) || dirs.has(filePath);
    },
    mkdir(dirPath) {
      dirs.add(dirPath);
    },
    readText(filePath) {
      return files.get(filePath) ?? null;
    },
    writeTextPrivate(filePath, content) {
      files.set(filePath, content);
      privateWrites.push(filePath);
    },
  };
  return { fs, files, dirs, privateWrites };
}

function jsonResponse(status: number, body: unknown): SidecarHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function createTestClock(): { clock: SidecarClockAdapter; sleeps: number[] } {
  const sleeps: number[] = [];
  let current = 1_700_000_000_000;
  return {
    sleeps,
    clock: {
      async sleep(ms) {
        sleeps.push(ms);
        current += ms;
      },
      now() {
        return current;
      },
    },
  };
}

describe('cross-platform path and command resolution', () => {
  test('resolves bundled node binary and paths for darwin, linux, and win32', () => {
    const darwinFs = createMemoryFs({
      '/Applications/Cairn.app/Contents/Resources/resources/node': '',
      '/Users/tester/Library/Application Support/Cairn/otel.env': 'OTEL=1\n',
    });
    const darwinPaths = resolveSidecarPaths({
      resourcesRoot: '/Applications/Cairn.app/Contents/Resources/resources',
      homeDir: '/Users/tester/Library/Application Support/Cairn',
      platform: 'darwin',
      fs: darwinFs.fs,
    });
    expect(darwinPaths.nodeBin).toBe('/Applications/Cairn.app/Contents/Resources/resources/node');
    expect(darwinPaths.serverEntry).toBe(
      '/Applications/Cairn.app/Contents/Resources/resources/server/dist/index.mjs',
    );
    expect(darwinPaths.runnerEntry).toBe(
      '/Applications/Cairn.app/Contents/Resources/resources/runner/dist/cli.mjs',
    );
    expect(darwinPaths.otelEnvFile).toBe(
      '/Users/tester/Library/Application Support/Cairn/otel.env',
    );

    const winFs = createMemoryFs({
      'C:\\Program Files\\Cairn\\resources\\node.exe': '',
    });
    const winPaths = resolveSidecarPaths({
      resourcesRoot: 'C:\\Program Files\\Cairn\\resources',
      homeDir: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn',
      platform: 'win32',
      fs: winFs.fs,
    });
    expect(winPaths.nodeBin).toBe('C:\\Program Files\\Cairn\\resources\\node.exe');
    expect(winPaths.serverEntry).toBe(
      'C:\\Program Files\\Cairn\\resources\\server\\dist\\index.mjs',
    );
    expect(winPaths.otelEnvFile).toBeNull();

    const linuxFs = createMemoryFs({});
    const linuxPaths = resolveSidecarPaths({
      resourcesRoot: '/opt/cairn/resources',
      homeDir: '/home/tester/.cairn',
      platform: 'linux',
      fs: linuxFs.fs,
      fallbackNodeBin: '/usr/bin/node',
    });
    expect(linuxPaths.nodeBin).toBe('/usr/bin/node');
    expect(linuxFs.dirs.has('/home/tester/.cairn')).toBe(true);
  });

  test('sets platform-specific process group and windowsHide flags', () => {
    const unixCmd = resolveNodeCommand({
      nodeBin: '/opt/cairn/node',
      entry: '/opt/cairn/server/dist/index.mjs',
      args: ['--flag'],
      env: { PORT: '4000' },
      cwd: '/opt/cairn/server',
      platform: 'linux',
    });
    expect(unixCmd.detached).toBe(true);
    expect(unixCmd.windowsHide).toBe(false);
    expect(unixCmd.args).toEqual(['/opt/cairn/server/dist/index.mjs', '--flag']);

    const winCmd = resolveNodeCommand({
      nodeBin: 'C:\\Cairn\\node.exe',
      entry: 'C:\\Cairn\\server\\dist\\index.mjs',
      args: [],
      env: { PORT: '4000' },
      cwd: 'C:\\Cairn\\server',
      platform: 'win32',
    });
    expect(winCmd.detached).toBe(false);
    expect(winCmd.windowsHide).toBe(true);
  });
});

describe('spawnNodeProcess and graceful/forced termination', () => {
  test('spawns and escalates SIGTERM to SIGKILL when process refuses to exit', async () => {
    const groupSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const { clock } = createTestClock();
    let alive = true;
    let fake: FakeChildRecord | undefined;

    const proc: SidecarProcessAdapter = {
      spawn(spec) {
        fake = createFakeChild(4242, spec, { ignoreTerm: true });
        return fake.process;
      },
      killProcessGroup(pid, signal) {
        groupSignals.push({ pid, signal });
        if (signal === 'SIGKILL') {
          alive = false;
          fake?.triggerExit(0, 'SIGKILL');
        }
      },
      isPidAlive() {
        return alive;
      },
      async allocateLoopbackPort() {
        return 41000;
      },
      currentPid() {
        return 999;
      },
    };

    const handle = spawnNodeProcess({
      nodeBin: '/usr/bin/node',
      entry: '/app/server.mjs',
      args: [],
      env: { HOST: '127.0.0.1' },
      cwd: '/app',
      platform: 'darwin',
      processAdapter: proc,
      clock,
    });
    expect(handle.pid).toBe(4242);

    await handle.terminate(10);
    expect(fake?.stdinClosed).toBe(true);
    expect(groupSignals).toEqual([
      { pid: 4242, signal: 'SIGTERM' },
      { pid: 4242, signal: 'SIGKILL' },
    ]);
  });

  test('throws descriptive error when spawn fails or returns no pid', () => {
    const { clock } = createTestClock();
    const failProc: SidecarProcessAdapter = {
      spawn() {
        throw new Error('ENOENT');
      },
      killProcessGroup() {},
      isPidAlive() {
        return false;
      },
      async allocateLoopbackPort() {
        return 41000;
      },
      currentPid() {
        return 999;
      },
    };

    expect(() =>
      spawnNodeProcess({
        nodeBin: '/missing/node',
        entry: '/app/server.mjs',
        args: [],
        env: {},
        cwd: '/app',
        platform: 'linux',
        processAdapter: failProc,
        clock,
      }),
    ).toThrow(/Failed to spawn \/app\/server\.mjs: ENOENT/);

    const noPidProc: SidecarProcessAdapter = {
      ...failProc,
      spawn() {
        return {
          pid: undefined,
          exitCode: null,
          killed: false,
          kill: () => true,
        };
      },
    };
    expect(() =>
      spawnNodeProcess({
        nodeBin: '/usr/bin/node',
        entry: '/app/server.mjs',
        args: [],
        env: {},
        cwd: '/app',
        platform: 'linux',
        processAdapter: noPidProc,
        clock,
      }),
    ).toThrow(/without a process id/);
  });
});

describe('waitForServerHealth and probeRemoteHost', () => {
  test('retries transient errors and succeeds when /api/server/version returns 200', async () => {
    const { clock, sleeps } = createTestClock();
    let calls = 0;
    const http: SidecarHttpAdapter = {
      async fetch(url) {
        expect(url).toBe('http://127.0.0.1:45555/api/server/version');
        calls += 1;
        if (calls === 1) throw new Error('ECONNREFUSED');
        if (calls === 2) return jsonResponse(503, { error: 'booting' });
        return jsonResponse(200, { version: '0.2.3' });
      },
    };

    const result = await waitForServerHealth('http://127.0.0.1:45555', {
      http,
      clock,
      maxAttempts: 5,
      intervalMs: 50,
    });
    expect(result).toEqual({ ok: true, attempts: 3 });
    expect(sleeps).toEqual([50, 50]);
  });

  test('fails on timeout and aborts early when process already exited', async () => {
    const { clock } = createTestClock();
    const http: SidecarHttpAdapter = {
      async fetch() {
        return jsonResponse(503, {});
      },
    };

    await expect(
      waitForServerHealth('http://127.0.0.1:45555', {
        http,
        clock,
        maxAttempts: 3,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/did not become healthy/);

    await expect(
      waitForServerHealth('http://127.0.0.1:45555', {
        http,
        clock,
        maxAttempts: 10,
        intervalMs: 10,
        isServerExited: () => true,
      }),
    ).rejects.toThrow(/exited before becoming healthy/);
  });

  test('probeRemoteHost handles 200, 401, root fallback, 5xx, and unreachable', async () => {
    const ok200: SidecarHttpAdapter = {
      async fetch() {
        return jsonResponse(200, {});
      },
    };
    expect(await probeRemoteHost('https://cairn.example.com', { http: ok200 })).toEqual({
      ok: true,
    });

    const ok401: SidecarHttpAdapter = {
      async fetch() {
        return jsonResponse(401, {});
      },
    };
    expect(await probeRemoteHost('https://cairn.example.com', { http: ok401 })).toEqual({
      ok: true,
    });

    const fallbackOk: SidecarHttpAdapter = {
      async fetch(url) {
        return url.endsWith('/api/server/version') ? jsonResponse(404, {}) : jsonResponse(200, {});
      },
    };
    expect(await probeRemoteHost('https://cairn.example.com', { http: fallbackOk })).toEqual({
      ok: true,
    });

    const server502: SidecarHttpAdapter = {
      async fetch() {
        return jsonResponse(502, {});
      },
    };
    expect(await probeRemoteHost('https://cairn.example.com', { http: server502 })).toEqual({
      ok: false,
      kind: 'answered',
      status: 502,
      origin: 'https://cairn.example.com',
    });

    const unreachable: SidecarHttpAdapter = {
      async fetch() {
        throw new Error('EHOSTUNREACH');
      },
    };
    expect(await probeRemoteHost('https://cairn.example.com', { http: unreachable })).toEqual({
      ok: false,
      kind: 'unreachable',
      origin: 'https://cairn.example.com',
    });
  });
});

describe('ensureLocalRunnerEnrolled', () => {
  test('reuses existing valid machine.json token without re-enrolling', async () => {
    const token = 'a'.repeat(64);
    const { fs } = createMemoryFs({
      '/home/tester/.cairn/machine.json': JSON.stringify({ machineId: 'm1', token }),
    });
    const requests: Array<{ url: string; headers?: Record<string, string> }> = [];
    const http: SidecarHttpAdapter = {
      async fetch(url, init) {
        requests.push({ url, headers: init?.headers });
        return jsonResponse(200, { machineId: 'm1' });
      },
    };

    const result = await ensureLocalRunnerEnrolled(
      'http://127.0.0.1:41234',
      '/home/tester/.cairn',
      {
        fs,
        http,
        platform: 'linux',
      },
    );
    expect(result).toEqual({ enrolled: true, reused: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://127.0.0.1:41234/api/machine/me');
    expect(requests[0]?.headers?.Authorization).toBe(`Bearer ${token}`);
  });

  test('enrolls a fresh runner under its own computer name with Origin and Sec-Fetch-Site headers and writes 0600 machine.json', async () => {
    const { fs, files, privateWrites } = createMemoryFs({});
    const seen: Array<{
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }> = [];
    const secretToken = 'b'.repeat(64);
    const http: SidecarHttpAdapter = {
      async fetch(url, init) {
        seen.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
        if (url.endsWith('/api/machine/enroll/start')) {
          return jsonResponse(200, { enrollId: 'enr-123' });
        }
        if (url.endsWith('/api/machine/enroll/confirm')) {
          return jsonResponse(200, {
            machine: { machineId: 'm-new', token: secretToken },
          });
        }
        return jsonResponse(404, {});
      },
    };

    const result = await ensureLocalRunnerEnrolled(
      'http://127.0.0.1:41234',
      '/home/tester/.cairn',
      {
        fs,
        http,
        platform: 'darwin',
      },
    );
    expect(result).toEqual({ enrolled: true, reused: false });
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[0]?.body ?? '{}')).toEqual({ name: hostname() });
    expect(seen[1]?.headers?.Origin).toBe('http://127.0.0.1:41234');
    expect(seen[1]?.headers?.['Sec-Fetch-Site']).toBe('same-origin');
    expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({ enrollId: 'enr-123' });
    expect(privateWrites).toEqual(['/home/tester/.cairn/machine.json']);
    const saved = JSON.parse(files.get('/home/tester/.cairn/machine.json') ?? '{}');
    expect(saved).toEqual({ machineId: 'm-new', token: secretToken });
  });

  test('never leaks bearer token in error messages when enrollment fails', async () => {
    const secretToken = 'c'.repeat(64);
    const { fs } = createMemoryFs({
      '/home/tester/.cairn/machine.json': JSON.stringify({ token: secretToken }),
    });
    const http: SidecarHttpAdapter = {
      async fetch(url) {
        if (url.endsWith('/api/machine/me')) return jsonResponse(401, {});
        return jsonResponse(500, { error: 'boom' });
      },
    };

    let caught = '';
    try {
      await ensureLocalRunnerEnrolled('http://127.0.0.1:41234', '/home/tester/.cairn', {
        fs,
        http,
        platform: 'linux',
      });
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).toContain('enroll/start');
    expect(caught).not.toContain(secretToken);
  });
});

describe('SidecarLifecycleManager state machine', () => {
  function setupManager(
    overrides: {
      spawnFailCount?: number;
      healthFailUntilAttempt?: number;
      runnerExists?: boolean;
      homeHeldFor?: number;
      soleOwnerWaitMs?: number;
      refuseEnroll?: boolean;
    } = {},
  ) {
    const { fs, files } = createMemoryFs({
      '/res/node': '',
      ...(overrides.runnerExists === false ? {} : { '/res/runner/dist/cli.mjs': '' }),
    });
    const { clock } = createTestClock();
    const lockedAt = clock.now();
    const spawned: FakeChildRecord[] = [];
    const enrollments: Array<string | undefined> = [];
    const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let nextPid = 5000;
    let spawnCount = 0;
    let healthChecks = 0;
    const alivePids = new Set<number>();

    const processAdapter: SidecarProcessAdapter = {
      spawn(spec) {
        spawnCount += 1;
        if (overrides.spawnFailCount !== undefined && spawnCount <= overrides.spawnFailCount) {
          throw new Error(`spawn failed #${spawnCount}`);
        }
        const pid = nextPid++;
        const record = createFakeChild(pid, spec);
        alivePids.add(pid);
        record.process.onExit?.(() => {
          alivePids.delete(pid);
        });
        spawned.push(record);
        return record.process;
      },
      killProcessGroup(pid, signal) {
        groupKills.push({ pid, signal });
        const target = spawned.find((item) => item.pid === pid);
        if (target) target.triggerExit(0, signal);
        alivePids.delete(pid);
      },
      isPidAlive(pid) {
        return alivePids.has(pid);
      },
      async allocateLoopbackPort() {
        return 42000 + spawnCount;
      },
      currentPid() {
        return 1001;
      },
    };

    const http: SidecarHttpAdapter = {
      async fetch(url, init) {
        if (url.endsWith('/api/server/version')) {
          healthChecks += 1;
          if (
            overrides.healthFailUntilAttempt !== undefined &&
            healthChecks <= overrides.healthFailUntilAttempt
          ) {
            return jsonResponse(503, {});
          }
          return jsonResponse(200, { version: '0.2.3' });
        }
        if (url.endsWith('/api/machine/enroll/start')) {
          return jsonResponse(200, { enrollId: 'enr-1' });
        }
        if (url.endsWith('/api/machine/enroll/confirm')) {
          enrollments.push(init?.headers?.Authorization);
          if (overrides.refuseEnroll) return jsonResponse(401, {});
          return jsonResponse(200, { machine: { machineId: 'm1', token: 'd'.repeat(64) } });
        }
        return jsonResponse(200, {});
      },
    };

    const adapters: SidecarAdapters = {
      process: processAdapter,
      http,
      fs,
      clock,
      runnerLock: {
        heldByOther: () => (clock.now() - lockedAt < (overrides.homeHeldFor ?? 0) ? 77 : null),
      },
    };

    const manager = createSidecarLifecycleManager({
      ...(overrides.soleOwnerWaitMs !== undefined
        ? { soleOwnerWaitMs: overrides.soleOwnerWaitMs }
        : {}),
      resourcesRoot: '/res',
      homeDir: '/home/cairn',
      platform: 'linux',
      adapters,
      healthMaxAttempts: 2,
      healthIntervalMs: 5,
      shutdownGraceMs: 5,
    });

    return { manager, spawned, groupKills, alivePids, files, enrollments };
  }

  test('handles spawn failure, records getBootError, and recovers via retryBoot', async () => {
    const { manager, spawned } = setupManager({ spawnFailCount: 1 });
    const snapshots: SidecarSnapshot[] = [];
    const unsubscribe = manager.subscribe((snapshot) => snapshots.push(snapshot));

    await expect(manager.startLocal()).rejects.toThrow(/spawn failed #1/);
    const err: BootErrorPayload | null = manager.getBootError();
    expect(err).not.toBeNull();
    expect(err?.activeId).toBe('local');
    expect(err?.hostUrl).toBeNull();
    expect(err?.message).toContain('spawn failed #1');
    expect(manager.getState().status).toBe('failed');

    const origin = await manager.retryBoot();
    expect(origin).toBe('http://127.0.0.1:42001');
    expect(manager.getBootError()).toBeNull();
    expect(manager.getState().status).toBe('running');
    expect(manager.getState().serverPid).toBe(spawned[0]?.pid);
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    unsubscribe();
  });

  test('waits for the previous app to let go of the data before it starts a server', async () => {
    const { manager, spawned } = setupManager({ homeHeldFor: 1_000, soleOwnerWaitMs: 8_000 });
    await manager.startLocal();
    expect(spawned).toHaveLength(1);
  });

  test('starts no second server on data that another app keeps using', async () => {
    const { manager, spawned } = setupManager({ homeHeldFor: 60_000, soleOwnerWaitMs: 8_000 });
    await expect(manager.startLocal()).rejects.toThrow(HOME_IN_USE);
    expect(manager.getBootError()?.message).toBe(HOME_IN_USE);
    expect(spawned).toHaveLength(0);
  });

  test('a server that ended by itself no longer counts as running', async () => {
    const { manager, spawned } = setupManager();
    await manager.startLocal();
    spawned[0]?.triggerExit(1, null);
    expect(manager.getState().serverPid).toBeNull();
    await manager.startLocal();
    expect(manager.getState().serverPid).toBe(spawned[1]?.pid);
  });

  test('terminates unhealthy server on health timeout and recovers on retryBoot', async () => {
    const { manager, spawned, groupKills } = setupManager({ healthFailUntilAttempt: 2 });

    await expect(manager.startLocal()).rejects.toThrow(/did not become healthy/);
    expect(manager.getBootError()?.message).toContain('did not become healthy');
    expect(manager.getState().serverPid).toBeNull();
    expect(groupKills.some((k) => k.pid === spawned[0]?.pid && k.signal === 'SIGTERM')).toBe(true);

    const origin = await manager.retryBoot();
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(manager.getBootError()).toBeNull();
    expect(manager.getState().status).toBe('running');
  });

  test('enrolls and toggles local runner cleanly and shuts down all sidecars', async () => {
    const { manager, spawned } = setupManager();
    await manager.startLocal();
    const started = await manager.startLocalRunner();
    expect(started).toBe(true);
    expect(manager.getState().runnerPid).toBe(spawned[1]?.pid);

    const disabled = await manager.setRunnerEnabled(false);
    expect(disabled).toBe(false);
    expect(manager.getState().runnerPid).toBeNull();
    expect(manager.getState().runnerDisabledByUser).toBe(true);

    const reenabled = await manager.setRunnerEnabled(true);
    expect(reenabled).toBe(true);
    expect(manager.getState().runnerPid).not.toBeNull();

    const toggledOff = await manager.setRunnerEnabled();
    expect(toggledOff).toBe(false);
    expect(manager.getState().runnerPid).toBeNull();

    await manager.shutdownAll();
    expect(manager.getState().status).toBe('idle');
    expect(manager.getState().origin).toBeNull();
    expect(manager.getState().serverPid).toBeNull();
  });

  test('runs this computer as the runner of another server, apart from its own server and data', async () => {
    const { manager, spawned, files, enrollments } = setupManager();
    await manager.startLocal();
    const remote = { origin: 'https://far.test/', authToken: 'device-token' };
    expect(await manager.startRemoteRunner(remote)).toBe(true);

    const runner = spawned.at(-1);
    expect(runner?.spec.env.CAIRN_HOME).toBe('/home/cairn/remote-runner');
    expect(runner?.spec.env.CAIRN_SERVER).toBe('https://far.test');
    expect(files.has('/home/cairn/remote-runner/machine.json')).toBe(true);
    expect(files.has('/home/cairn/machine.json')).toBe(false);
    expect(enrollments).toEqual(['Bearer device-token']);
    expect(manager.getState().serverPid).toBeNull();

    const before = spawned.length;
    expect(await manager.startRemoteRunner(remote)).toBe(true);
    expect(spawned).toHaveLength(before);

    await manager.startLocal();
    expect(manager.getState().origin).toContain('127.0.0.1');
    expect(manager.getState().runnerPid).toBeNull();
  });

  test('says why this computer could not join another server', async () => {
    const { manager } = setupManager({ refuseEnroll: true });
    await expect(
      manager.startRemoteRunner({ origin: 'https://far.test', authToken: 'old' }),
    ).rejects.toThrow(/HTTP 401/);
  });

  test('reaps surviving orphan pids cleanly', async () => {
    const { manager, alivePids, groupKills } = setupManager();
    alivePids.add(8801);
    alivePids.add(8802);

    const reaped = await manager.reapOrphans([8801, 8802, 8803]);
    expect(reaped).toEqual([8801, 8802]);
    expect(groupKills.map((k) => k.pid)).toEqual([8801, 8802]);
  });
});

describe('real loopback HTTP server integration', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('spawns real loopback server fixture, verifies health, enrolls runner with 0600 credentials, and shuts down cleanly', {
    timeout: 20_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-sidecar-it-'));
    tempDirs.push(root);
    const resourcesRoot = join(root, 'resources');
    const homeDir = join(root, 'home');
    const serverDist = join(resourcesRoot, 'server', 'dist');
    mkdirSync(serverDist, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    const fixtureScript = `
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
const host = process.env.HOST || '127.0.0.1';
const issuedToken = '${'f'.repeat(64)}';
let enrolled = false;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  if (req.method === 'GET' && req.url === '/api/server/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '0.2.3-fixture' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/api/machine/me') {
    if (enrolled && req.headers.authorization === 'Bearer ' + issuedToken) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ machineId: 'mch-fixture' }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/machine/enroll/start') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ enrollId: 'enr-fixture', name: body.name }));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/machine/enroll/confirm') {
    enrolled = true;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ machine: { machineId: 'mch-fixture', token: issuedToken } }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host);
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
`;
    writeFileSync(join(serverDist, 'index.mjs'), fixtureScript, 'utf8');

    const adapters = createNodeSidecarAdapters();
    const manager = createSidecarLifecycleManager({
      resourcesRoot,
      homeDir,
      fallbackNodeBin: process.execPath,
      adapters,
      healthMaxAttempts: 40,
      healthIntervalMs: 50,
      shutdownGraceMs: 1_500,
    });

    try {
      const origin = await manager.startLocal();
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const serverPid = manager.getState().serverPid;
      expect(serverPid).toBeTypeOf('number');
      expect(pidAlive(serverPid ?? -1)).toBe(true);

      const firstEnroll = await ensureLocalRunnerEnrolled(origin, homeDir, {
        fs: adapters.fs,
        http: adapters.http,
      });
      expect(firstEnroll).toEqual({ enrolled: true, reused: false });

      const machineFile = join(homeDir, 'machine.json');
      const persisted = JSON.parse(readFileSync(machineFile, 'utf8'));
      expect(persisted.machineId).toBe('mch-fixture');
      if (process.platform !== 'win32') {
        expect(statSync(machineFile).mode & 0o777).toBe(0o600);
      }

      const secondEnroll = await ensureLocalRunnerEnrolled(origin, homeDir, {
        fs: adapters.fs,
        http: adapters.http,
      });
      expect(secondEnroll).toEqual({ enrolled: true, reused: true });

      await manager.shutdownAll();
      expect(manager.getState().status).toBe('idle');
      expect(pidAlive(serverPid ?? -1)).toBe(false);
    } finally {
      await manager.shutdownAll();
    }
  });

  test('ensureLocalRunnerEnrolled reuses machine.json via device.json after pairing token is stripped', async () => {
    const files = new Map<string, string>([
      [
        '/home/cairn/machine.json',
        JSON.stringify({
          machineId: 'm_local_1',
          teamId: 't1',
          serverUrl: 'http://127.0.0.1:41000',
        }),
      ],
      ['/home/cairn/device.json', JSON.stringify({ publicKey: 'pk' })],
    ]);
    const calls: string[] = [];
    const result = await ensureLocalRunnerEnrolled('http://127.0.0.1:52000', '/home/cairn', {
      platform: 'linux',
      fs: {
        exists: (p) => files.has(p),
        mkdir: () => {},
        readText: (p) => files.get(p) ?? null,
        writeTextPrivate: (p, c) => {
          files.set(p, c);
        },
      },
      http: {
        async fetch(url) {
          calls.push(url);
          if (url.endsWith('/api/bootstrap')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ machines: [{ id: 'm_local_1' }] }),
            };
          }
          return {
            ok: false,
            status: 409,
            json: async () => ({ error: 'already enrolled' }),
          };
        },
      },
    });
    expect(result).toEqual({ enrolled: true, reused: true });
    expect(calls).toEqual(['http://127.0.0.1:52000/api/bootstrap']);
    expect(JSON.parse(files.get('/home/cairn/machine.json') ?? '')).toEqual({
      machineId: 'm_local_1',
      teamId: 't1',
      serverUrl: 'http://127.0.0.1:52000',
    });
  });

  test('startLocalRunner does not spawn a duplicate runner when another app holds runner.lock', async () => {
    const { fs: memFs } = createMemoryFs({
      '/resources/server/dist/index.mjs': 'console.log(1)',
      '/resources/runner/dist/cli.mjs': 'console.log(2)',
      '/resources/node': 'bin',
      '/home/cairn/machine.json': JSON.stringify({
        machineId: 'm1',
        teamId: 't1',
        serverUrl: 'http://localhost:45123',
      }),
      '/home/cairn/device.json': JSON.stringify({ publicKey: 'pk' }),
    });
    const spawned: string[] = [];
    const { clock } = createTestClock();
    const adapters = {
      fs: memFs,
      clock,
      runnerLock: {
        heldByOther: () => 42424,
      },
      http: {
        fetch: async (url: string) => {
          if (url.endsWith('/api/server/version')) return jsonResponse(200, { version: '0.1.0' });
          return jsonResponse(200, { machines: [{ id: 'm1' }] });
        },
      },
      process: {
        allocateLoopbackPort: async () => 45123,
        spawn(command: CommandResolution) {
          spawned.push(command.args.join(' '));
          return createFakeChild(51000 + spawned.length, command).process;
        },
        killProcessGroup() {},
        isPidAlive: () => true,
        currentPid: () => 9999,
      },
    };
    const manager = createSidecarLifecycleManager({
      resourcesRoot: '/resources',
      homeDir: '/home/cairn',
      platform: 'darwin',
      adapters,
    });
    const origin = await manager.startLocal();
    const started = await manager.startLocalRunner(origin);
    expect(started).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(manager.getState().runnerPid).toBeNull();
    expect(manager.getState().externalRunnerPid).toBe(42424);
  });

  test('setRunnerEnabled restarts a paused remote runner and clears its target on shutdownAll', async () => {
    const { fs: memFs } = createMemoryFs({
      '/resources/server/dist/index.mjs': 'console.log(1)',
      '/resources/runner/dist/cli.mjs': 'console.log(2)',
      '/resources/node': 'bin',
      '/home/cairn/remote-runner/machine.json': JSON.stringify({
        machineId: 'm_remote_1',
        teamId: 't1',
        serverUrl: 'https://far.example.test',
      }),
      '/home/cairn/remote-runner/device.json': JSON.stringify({ publicKey: 'pk' }),
    });
    const spawned: string[] = [];
    const { clock } = createTestClock();
    const adapters: SidecarAdapters = {
      fs: memFs,
      clock,
      runnerLock: { heldByOther: () => null },
      http: {
        fetch: async () => jsonResponse(200, { machines: [{ id: 'm_remote_1' }] }),
      },
      process: {
        allocateLoopbackPort: async () => 45123,
        spawn(command: CommandResolution) {
          spawned.push(command.args.join(' '));
          return createFakeChild(52000 + spawned.length, command).process;
        },
        killProcessGroup() {},
        isPidAlive: () => true,
        currentPid: () => 9999,
      },
    };
    const manager = createSidecarLifecycleManager({
      resourcesRoot: '/resources',
      homeDir: '/home/cairn',
      platform: 'darwin',
      adapters,
    });
    const started = await manager.startRemoteRunner({
      origin: 'https://far.example.test',
      authToken: 'tok_remote_secret',
    });
    expect(started).toBe(true);
    expect(spawned).toHaveLength(1);

    const disabled = await manager.setRunnerEnabled(false);
    expect(disabled).toBe(false);
    expect(manager.getState().runnerPid).toBeNull();
    expect(manager.getState().runnerDisabledByUser).toBe(true);

    const restarted = await manager.setRunnerEnabled(true);
    expect(restarted).toBe(true);
    expect(spawned).toHaveLength(2);
    expect(manager.getState().runnerPid).not.toBeNull();

    await manager.shutdownAll();
    const afterShutdown = await manager.setRunnerEnabled(true);
    expect(afterShutdown).toBe(false);
    expect(spawned).toHaveLength(2);
  });

  test('spawns server, local runner, and remote runner with durable homeDir cwd outside resourcesRoot on darwin and win32', async () => {
    for (const cfg of [
      {
        platform: 'darwin' as const,
        resourcesRoot: '/Applications/Cairn.app/Contents/Resources/resources',
        homeDir: '/Users/tester/Library/Application Support/Cairn',
        remoteHome: '/Users/tester/Library/Application Support/Cairn/remote-runner',
        nodePath: '/Applications/Cairn.app/Contents/Resources/resources/node',
        serverEntry: '/Applications/Cairn.app/Contents/Resources/resources/server/dist/index.mjs',
        runnerEntry: '/Applications/Cairn.app/Contents/Resources/resources/runner/dist/cli.mjs',
        localMachine: '/Users/tester/Library/Application Support/Cairn/machine.json',
        localDevice: '/Users/tester/Library/Application Support/Cairn/device.json',
        remoteMachine: '/Users/tester/Library/Application Support/Cairn/remote-runner/machine.json',
        remoteDevice: '/Users/tester/Library/Application Support/Cairn/remote-runner/device.json',
      },
      {
        platform: 'win32' as const,
        resourcesRoot: 'C:\\Program Files\\Cairn\\resources',
        homeDir: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn',
        remoteHome: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn\\remote-runner',
        nodePath: 'C:\\Program Files\\Cairn\\resources\\node.exe',
        serverEntry: 'C:\\Program Files\\Cairn\\resources\\server\\dist\\index.mjs',
        runnerEntry: 'C:\\Program Files\\Cairn\\resources\\runner\\dist\\cli.mjs',
        localMachine: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn\\machine.json',
        localDevice: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn\\device.json',
        remoteMachine: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn\\remote-runner\\machine.json',
        remoteDevice: 'C:\\Users\\tester\\AppData\\Roaming\\Cairn\\remote-runner\\device.json',
      },
    ]) {
      const { fs: memFs } = createMemoryFs({
        [cfg.nodePath]: 'bin',
        [cfg.serverEntry]: 'server',
        [cfg.runnerEntry]: 'runner',
        [cfg.localMachine]: JSON.stringify({
          machineId: 'm_local_1',
          teamId: 't1',
          serverUrl: 'http://127.0.0.1:45123',
        }),
        [cfg.localDevice]: JSON.stringify({ publicKey: 'pk_local' }),
        [cfg.remoteMachine]: JSON.stringify({
          machineId: 'm_remote_1',
          teamId: 't1',
          serverUrl: 'https://far.example.test',
        }),
        [cfg.remoteDevice]: JSON.stringify({ publicKey: 'pk' }),
      });
      const spawned: CommandResolution[] = [];
      const { clock } = createTestClock();
      const adapters: SidecarAdapters = {
        fs: memFs,
        clock,
        runnerLock: { heldByOther: () => null },
        http: {
          fetch: async () =>
            jsonResponse(200, {
              version: '1.0.0',
              machines: [{ id: 'm_local_1' }, { id: 'm_remote_1' }],
            }),
        },
        process: {
          allocateLoopbackPort: async () => 45123,
          spawn(command: CommandResolution) {
            spawned.push(command);
            return createFakeChild(61000 + spawned.length, command).process;
          },
          killProcessGroup() {},
          isPidAlive: () => true,
          currentPid: () => 9999,
        },
      };
      const manager = createSidecarLifecycleManager({
        resourcesRoot: cfg.resourcesRoot,
        homeDir: cfg.homeDir,
        platform: cfg.platform,
        adapters,
      });
      await manager.startLocal();
      await manager.startLocalRunner();
      expect(spawned).toHaveLength(2);
      expect(spawned[0]?.cwd).toBe(cfg.homeDir);
      expect(spawned[1]?.cwd).toBe(cfg.homeDir);
      expect(spawned[0]?.cwd.startsWith(cfg.resourcesRoot)).toBe(false);
      expect(spawned[1]?.cwd.startsWith(cfg.resourcesRoot)).toBe(false);

      await manager.shutdownAll();

      const remoteManager = createSidecarLifecycleManager({
        resourcesRoot: cfg.resourcesRoot,
        homeDir: cfg.homeDir,
        platform: cfg.platform,
        adapters,
      });
      await remoteManager.startRemoteRunner({
        origin: 'https://far.example.test',
        authToken: 'tok_remote_secret',
      });
      expect(spawned).toHaveLength(3);
      expect(spawned[2]?.cwd).toBe(cfg.remoteHome);
      expect(spawned[2]?.cwd.startsWith(cfg.resourcesRoot)).toBe(false);
      await remoteManager.shutdownAll();
    }
  });
});
