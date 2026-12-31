import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunnerDrainReporter } from '../src/engine/machine-oar-runner/drain-reporter.js';
import {
  createDesktopHostLifecycle,
  type ParentWatcherFactory,
} from '../src/machine/desktop-host/lifecycle.js';
import { resolveDesktopHostPaths } from '../src/machine/desktop-host/paths.js';
import { startDesktopHostServer } from '../src/machine/desktop-host/service.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-desktop-host-lifecycle-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeWatcher() {
  const active = new Map<number, () => void>();
  const watchParent: ParentWatcherFactory = ({ pid, onDead }) => {
    active.set(pid, onDead);
    return () => {
      if (active.get(pid) === onDead) active.delete(pid);
    };
  };
  return {
    watchParent,
    activePids: () => [...active.keys()],
    killParent: (pid: number) => active.get(pid)?.(),
  };
}

describe('desktop-host detached lifecycle state machine', () => {
  it('exits immediately on parent exit when both server and runner are idle', async () => {
    const watcher = createFakeWatcher();
    let shutdowns = 0;
    const lifecycle = createDesktopHostLifecycle({
      appDataDir: '/tmp/app-data',
      runtimeVersion: '0.2.3',
      entryPath: '/app/cli.js',
      initialParentPid: 1001,
      watchParent: watcher.watchParent,
      readLocalServerInFlight: async () => 0,
      readRunnerInFlight: () => 0,
      isServerRunning: () => true,
      isRunnerRunning: () => true,
      onShutdown: () => {
        shutdowns += 1;
      },
    });

    expect(watcher.activePids()).toEqual([1001]);
    await lifecycle.handleParentDead();
    expect(shutdowns).toBe(1);
    expect(lifecycle.state()).toBe('stopped');
  });

  it('transitions to parent_exited_draining while server or runner has in-flight work and exits once drained', async () => {
    const watcher = createFakeWatcher();
    let serverInFlight = 0;
    let runnerInFlight = 1;
    let shutdowns = 0;
    const lifecycle = createDesktopHostLifecycle({
      appDataDir: '/tmp/app-data',
      runtimeVersion: '0.2.3',
      entryPath: '/app/cli.js',
      initialParentPid: 2001,
      drainPollMs: 60_000,
      watchParent: watcher.watchParent,
      readLocalServerInFlight: async () => serverInFlight,
      readRunnerInFlight: () => runnerInFlight,
      isServerRunning: () => false,
      isRunnerRunning: () => true,
      onShutdown: () => {
        shutdowns += 1;
      },
    });

    await lifecycle.handleParentDead();
    expect(shutdowns).toBe(0);
    expect(lifecycle.state()).toBe('parent_exited_draining');
    expect((await lifecycle.health()).inFlightCount).toBe(1);
    expect(await lifecycle.pollDrainOnce()).toBe(false);
    expect(shutdowns).toBe(0);

    runnerInFlight = 0;
    serverInFlight = 0;
    expect(await lifecycle.pollDrainOnce()).toBe(true);
    expect(shutdowns).toBe(1);
    expect(lifecycle.state()).toBe('stopped');
    lifecycle.dispose();
  });

  it('cancels draining on attach, switches parent watcher, and defers version swap while busy', async () => {
    const watcher = createFakeWatcher();
    let serverInFlight = 2;
    let shutdowns = 0;
    const lifecycle = createDesktopHostLifecycle({
      appDataDir: '/tmp/app-data',
      runtimeVersion: '0.2.3',
      entryPath: '/app/v1/cli.js',
      initialParentPid: 3001,
      drainPollMs: 60_000,
      watchParent: watcher.watchParent,
      readLocalServerInFlight: async () => serverInFlight,
      readRunnerInFlight: () => 0,
      isServerRunning: () => true,
      isRunnerRunning: () => true,
      onShutdown: () => {
        shutdowns += 1;
      },
    });

    await lifecycle.handleParentDead();
    expect(lifecycle.state()).toBe('parent_exited_draining');

    const busyAttach = await lifecycle.attach({
      parentPid: 3002,
      clientVersion: '0.2.4',
      entryPath: '/app/v2/cli.js',
    });
    expect(busyAttach).toMatchObject({
      ok: true,
      hostState: 'running',
      parentPid: 3002,
      inFlightCount: 2,
      versionMismatch: true,
      restartPendingOnIdle: true,
      restartRecommended: false,
    });
    expect(watcher.activePids()).toEqual([3002]);

    expect(await lifecycle.shutdownIfIdle()).toEqual({
      ok: false,
      shuttingDown: false,
      inFlightCount: 2,
      restartPendingOnIdle: true,
    });
    expect(shutdowns).toBe(0);

    serverInFlight = 0;
    expect(await lifecycle.shutdownIfIdle()).toEqual({
      ok: true,
      shuttingDown: true,
      inFlightCount: 0,
      restartPendingOnIdle: false,
    });
    expect(shutdowns).toBe(1);
    lifecycle.dispose();
  });
});

describe('runner drain reporter', () => {
  it('prefers IPC and falls back to atomic runner-drain-status.json when IPC is absent', () => {
    const sent: Array<{ type: 'in_flight'; count: number }> = [];
    const ipcReporter = createRunnerDrainReporter({ send: (msg) => sent.push(msg) });
    ipcReporter.report(2);
    ipcReporter.report(2);
    ipcReporter.report(0);
    ipcReporter.dispose();
    expect(sent).toEqual([
      { type: 'in_flight', count: 2 },
      { type: 'in_flight', count: 0 },
    ]);

    const dir = makeTempDir();
    const drainFile = join(dir, 'runner-drain-status.json');
    const fileReporter = createRunnerDrainReporter({ send: null, filePath: drainFile, pid: 4321 });
    fileReporter.report(3);
    const parsed = JSON.parse(readFileSync(drainFile, 'utf8')) as { pid: number; count: number };
    expect(parsed.pid).toBe(4321);
    expect(parsed.count).toBe(3);
    fileReporter.dispose();
    expect(existsSync(drainFile)).toBe(false);
  });
});

describe('desktop-host HTTP lifecycle endpoints', () => {
  it('serves authenticated /health, /host/attach, /host/shutdown-if-idle and removes runtime file on close', async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopHostPaths({ env: { CAIRN_DESKTOP_DATA_DIR: dir } });
    let inFlight = 1;
    let shutdownCalls = 0;
    const watcher = createFakeWatcher();
    const handle = await startDesktopHostServer({
      paths,
      autoBoot: false,
      parentPid: 5001,
      runtimeVersion: '0.2.3',
      entryPath: '/app/cli.js',
      watchParent: watcher.watchParent,
      readLocalServerInFlight: async () => inFlight,
      readRunnerInFlight: () => 0,
      onLifecycleShutdown: () => {
        shutdownCalls += 1;
      },
    });

    try {
      const runtime = JSON.parse(readFileSync(paths.runtimeFile, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(runtime).toMatchObject({
        url: handle.url,
        port: handle.port,
        token: handle.token,
        pid: process.pid,
        appDataDir: dir,
        runtimeVersion: '0.2.3',
        entryPath: '/app/cli.js',
      });

      const unauth = await fetch(`${handle.url}/health`);
      expect(unauth.status).toBe(401);

      const authHeaders = {
        authorization: `Bearer ${handle.token}`,
        'content-type': 'application/json',
      };
      const healthRes = await fetch(`${handle.url}/health`, { headers: authHeaders });
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        pid: process.pid,
        appDataDir: dir,
        runtimeVersion: '0.2.3',
        hostState: 'running',
        parentPid: 5001,
        inFlightCount: 1,
      });

      await handle.lifecycle.handleParentDead();
      const attachRes = await fetch(`${handle.url}/host/attach`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ parentPid: 5002, clientVersion: '0.2.4' }),
      });
      expect(attachRes.status).toBe(200);
      expect(await attachRes.json()).toMatchObject({
        ok: true,
        hostState: 'running',
        parentPid: 5002,
        versionMismatch: true,
        restartPendingOnIdle: true,
      });

      const busyShutdownRes = await fetch(`${handle.url}/host/shutdown-if-idle`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(await busyShutdownRes.json()).toMatchObject({
        ok: false,
        shuttingDown: false,
        inFlightCount: 1,
      });
      expect(shutdownCalls).toBe(0);

      inFlight = 0;
      const idleShutdownRes = await fetch(`${handle.url}/host/shutdown-if-idle`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(await idleShutdownRes.json()).toMatchObject({
        ok: true,
        shuttingDown: true,
        inFlightCount: 0,
      });
      expect(shutdownCalls).toBe(1);
    } finally {
      await handle.close();
    }

    expect(existsSync(paths.runtimeFile)).toBe(false);
  });

  it('auto-drains and shuts down as soon as inFlight hits 0 while restartPendingOnIdle is active', async () => {
    let inFlight = 2;
    let shutdownCalls = 0;
    const lifecycle = createDesktopHostLifecycle({
      pid: 7777,
      appDataDir: '/tmp/cairn-drain-pending',
      runtimeVersion: '0.2.3',
      entryPath: '/app/old/cli.mjs',
      initialParentPid: 5001,
      drainPollMs: 15,
      readLocalServerInFlight: async () => inFlight,
      readRunnerInFlight: () => 0,
      isServerRunning: () => true,
      isRunnerRunning: () => true,
      onShutdown: () => {
        shutdownCalls += 1;
      },
      watchParent: () => () => {},
    });

    try {
      const attach = await lifecycle.attach({
        parentPid: 5002,
        clientVersion: '0.2.4',
        entryPath: '/app/new/cli.mjs',
      });
      expect(attach.restartPendingOnIdle).toBe(true);
      expect(shutdownCalls).toBe(0);

      expect(await lifecycle.pollDrainOnce()).toBe(false);
      expect(shutdownCalls).toBe(0);

      inFlight = 0;
      expect(await lifecycle.pollDrainOnce()).toBe(true);
      expect(shutdownCalls).toBe(1);
      expect(lifecycle.state()).toBe('stopped');
    } finally {
      lifecycle.dispose();
    }
  });
});
