import { describe, expect, it, vi } from 'vitest';
import {
  createNodeSidecarAdapters,
  resolveNodeCommand,
  spawnNodeProcess,
} from '../src/node/client-host/sidecar-adapters.js';
import {
  ensureLocalRunnerEnrolled,
  probeRemoteHost,
  waitForServerHealth,
} from '../src/node/client-host/sidecar-network.js';

describe('sidecar-adapters extracted module', () => {
  it('resolveNodeCommand sets detached/windowsHide per platform and optional ipc', () => {
    const mac = resolveNodeCommand({
      nodeBin: '/usr/local/bin/node',
      entry: '/app/server.js',
      args: ['--port', '8787'],
      cwd: '/app',
      platform: 'darwin',
      ipc: true,
    });
    expect(mac.detached).toBe(true);
    expect(mac.windowsHide).toBe(false);
    expect(mac.ipc).toBe(true);
    expect(mac.args).toEqual(['/app/server.js', '--port', '8787']);

    const win = resolveNodeCommand({
      nodeBin: 'C:\\node.exe',
      entry: 'C:\\app\\server.js',
      cwd: 'C:\\app',
      platform: 'win32',
    });
    expect(win.detached).toBe(false);
    expect(win.windowsHide).toBe(true);
    expect(win.ipc).toBeUndefined();
  });

  it('spawnNodeProcess rejects invalid child pid and terminates live process cleanly', async () => {
    const clock = { sleep: vi.fn(async () => {}), now: vi.fn(() => 1_000) };
    expect(() =>
      spawnNodeProcess({
        nodeBin: 'node',
        entry: 'bad.js',
        cwd: '/tmp',
        processAdapter: {
          spawn: () => ({ pid: undefined, exitCode: null, killed: false, kill: () => true }),
          killProcessGroup: () => {},
          isPidAlive: () => false,
          allocateLoopbackPort: async () => 0,
          currentPid: () => 1,
        },
        clock,
      }),
    ).toThrow(/without a process id/);

    const killGroup = vi.fn();
    const killChild = vi.fn((_sig?: NodeJS.Signals | number) => true);
    let exited = false;
    let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    const handle = spawnNodeProcess({
      nodeBin: 'node',
      entry: 'ok.js',
      cwd: '/tmp',
      processAdapter: {
        spawn: () => ({
          pid: 4242,
          get exitCode() {
            return exited ? 0 : null;
          },
          killed: false,
          kill: (sig) => {
            killChild(sig);
            exited = true;
            exitCb?.(0, 'SIGTERM');
            return true;
          },
          onExit: (cb) => {
            exitCb = cb;
            return () => {};
          },
        }),
        killProcessGroup: killGroup,
        isPidAlive: () => !exited,
        allocateLoopbackPort: async () => 0,
        currentPid: () => 1,
      },
      clock,
    });
    await handle.terminate(100);
    expect(killGroup).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(handle.isExited()).toBe(true);
  });

  it('createNodeSidecarAdapters returns complete process/http/fs/clock/runnerLock adapters', () => {
    const adapters = createNodeSidecarAdapters();
    expect(adapters.process.currentPid()).toBe(process.pid);
    expect(typeof adapters.http.fetch).toBe('function');
    expect(typeof adapters.fs.writeTextPrivate).toBe('function');
    expect(typeof adapters.clock.now()).toBe('number');
    expect(typeof adapters.runnerLock?.heldByOther).toBe('function');
  });
});

describe('sidecar-network extracted module', () => {
  it('waitForServerHealth aborts immediately when server exits early', async () => {
    await expect(
      waitForServerHealth('http://127.0.0.1:8787/', {
        http: { fetch: vi.fn() },
        clock: { sleep: vi.fn(async () => {}), now: () => 0 },
        maxAttempts: 5,
        isServerExited: () => true,
      }),
    ).rejects.toThrow(/exited before becoming healthy/);
  });

  it('probeRemoteHost returns answered status on 5xx root fallback and unreachable on error', async () => {
    const res503 = await probeRemoteHost('https://host.example/', {
      http: {
        fetch: vi
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) })
          .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) }),
      },
    });
    expect(res503).toEqual({
      ok: false,
      kind: 'answered',
      status: 503,
      origin: 'https://host.example',
    });

    const unreach = await probeRemoteHost('https://down.example', {
      http: { fetch: vi.fn().mockRejectedValue(new Error('ENOTFOUND')) },
    });
    expect(unreach).toEqual({ ok: false, kind: 'unreachable', origin: 'https://down.example' });
  });

  it('ensureLocalRunnerEnrolled reuses valid machine token and updates drifted serverUrl', async () => {
    const written: Record<string, string> = {};
    const result = await ensureLocalRunnerEnrolled('http://127.0.0.1:9000/', '/home/cairn', {
      platform: 'linux',
      fs: {
        exists: () => false,
        mkdir: () => {},
        readText: () =>
          JSON.stringify({ machineId: 'm1', token: 'tok1', serverUrl: 'http://127.0.0.1:8787' }),
        writeTextPrivate: (p, c) => {
          written[p] = c;
        },
      },
      http: {
        fetch: vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }),
      },
    });
    expect(result).toEqual({ enrolled: true, reused: true });
    expect(JSON.parse(written['/home/cairn/machine.json'] ?? '{}').serverUrl).toBe(
      'http://127.0.0.1:9000',
    );
  });
});
