import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, connect as netConnect, type Socket } from 'node:net';
import type { ComputerScreenRequest } from '@cairn/shared';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import {
  probeDesktop,
  probeMacPermissionsAsync,
  resolveCuaDriverBinary,
} from './desktop-stream-probe.js';
import {
  awaitWithAbort,
  DEFAULT_VNC_KILL_GRACE_MS,
  DEFAULT_WARM_VNC_IDLE_TTL_MS,
  type DesktopStreamDeps,
  displayOf,
  MAC_PERMISSION_PROBE_TIMEOUT_MS,
  READY_POLL_MS,
  READY_TIMEOUT_MS,
  sleepMs,
  throwIfAborted,
  VNC_BINARY,
  type WarmDesktopStreamPool,
  type WarmVncEntry,
} from './desktop-stream-types.js';
import { negotiateMacScreenCapture } from './mac-screen-capture.js';
import { loadMacUnlockCredentials } from './mac-vnc-credentials.js';
import {
  connectMacVncStream,
  MAC_SCREEN_SHARING_HOST,
  MAC_SCREEN_SHARING_PORT,
  resolveLocalVncPassword,
} from './mac-vnc-stream.js';
import {
  createWindowsDesktopStream,
  negotiateWindowsScreenCapture,
} from './windows-screen-capture.js';

function terminateVncChild(child: ChildProcess, graceMs = DEFAULT_VNC_KILL_GRACE_MS): void {
  if (child.exitCode != null || child.signalCode != null) return;
  try {
    child.kill('SIGTERM');
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    if (code !== 'ESRCH') {
      console.warn('[desktop-stream-transport] failed to send SIGTERM to VNC child', {
        pid: child.pid,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  child.unref?.();
  const forceKill = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
        if (code !== 'ESRCH') {
          console.warn('[desktop-stream-transport] failed to send SIGKILL to VNC child', {
            pid: child.pid,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }, graceMs);
  forceKill.unref?.();
  child.once('exit', () => clearTimeout(forceKill));
}

export function createWarmDesktopStreamPool(options?: {
  killGraceMs?: number;
}): WarmDesktopStreamPool {
  const killGraceMs = options?.killGraceMs ?? DEFAULT_VNC_KILL_GRACE_MS;
  const entries = new Map<string, WarmVncEntry>();
  const clearTimer = (entry: WarmVncEntry) => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };
  const evict = (display: string, killProcess = true) => {
    const entry = entries.get(display);
    if (entry === undefined) return;
    clearTimer(entry);
    entries.delete(display);
    if (killProcess) {
      terminateVncChild(entry.child, killGraceMs);
    }
  };
  return {
    get: (display) => entries.get(display),
    set: (display, entry) => {
      const previous = entries.get(display);
      if (previous !== undefined && previous !== entry) {
        evict(display, true);
      }
      entries.set(display, entry);
    },
    evict,
    dispose: () => {
      for (const display of [...entries.keys()]) {
        evict(display, true);
      }
    },
  };
}

export const defaultWarmDesktopStreamPool = createWarmDesktopStreamPool();

export function resolveWarmVncIdleTtlMs(deps: DesktopStreamDeps, env: NodeJS.ProcessEnv): number {
  if (deps.warmIdleTtlMs !== undefined) {
    return Number.isFinite(deps.warmIdleTtlMs) && deps.warmIdleTtlMs > 0 ? deps.warmIdleTtlMs : 0;
  }
  const raw = env.CAIRN_DESKTOP_WARM_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed > 0 ? parsed : 0;
  }
  return DEFAULT_WARM_VNC_IDLE_TTL_MS;
}

async function ephemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

async function openWhenListening(
  open: (port: number) => Socket,
  port: number,
  child: ChildProcess,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>,
): Promise<Socket> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let exited = child.exitCode !== null;
  child.once('exit', () => {
    exited = true;
  });
  while (!exited && !signal.aborted && Date.now() < deadline) {
    const socket = open(port);
    const opened = await new Promise<boolean>((resolve) => {
      socket.once('connect', () => resolve(true));
      socket.once('error', () => resolve(false));
    });
    if (opened) return socket;
    socket.destroy();
    await sleep(READY_POLL_MS);
  }
  throw new Error(
    exited ? 'the desktop VNC server exited' : 'the desktop VNC server never came up',
  );
}

export async function connectDesktopScreen(
  request: Pick<ComputerScreenRequest, 'kind'> & { signal: AbortSignal },
  deps: DesktopStreamDeps = {},
): Promise<ComputerScreenConnection> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  let effectiveDeps = deps;
  if (platform === 'darwin' && deps.macPermissions === undefined) {
    throwIfAborted(request.signal);
    const cuaBin =
      deps.cuaBinary !== undefined
        ? deps.cuaBinary
        : resolveCuaDriverBinary({
            platform,
            env,
            ...(deps.home !== undefined ? { home: deps.home } : {}),
            ...(deps.cairnHome !== undefined ? { cairnHome: deps.cairnHome } : {}),
            ...(deps.hasBinary !== undefined ? { hasBinary: deps.hasBinary } : {}),
            ...(deps.darwinAppDirs !== undefined ? { darwinAppDirs: deps.darwinAppDirs } : {}),
          });
    if (cuaBin !== null) {
      const macPermissions = await probeMacPermissionsAsync(
        cuaBin,
        MAC_PERMISSION_PROBE_TIMEOUT_MS,
        request.signal,
      );
      throwIfAborted(request.signal);
      effectiveDeps = { ...deps, cuaBinary: cuaBin, macPermissions };
    }
  }
  const probe = probeDesktop(effectiveDeps);
  if (!probe.ready) throw new Error(`the desktop is unavailable (${probe.reason})`);
  if (request.kind === 'terminal') throw new Error('the desktop has no terminal');

  const display = displayOf(env, deps);
  if (platform === 'linux' && display !== undefined) {
    const run =
      deps.spawnProcess ?? ((command, args) => spawn(command, [...args], { stdio: 'ignore' }));
    const openSocket = deps.openSocket ?? ((target) => netConnect(target, '127.0.0.1'));
    const sleep = deps.sleep ?? sleepMs;
    const warmIdleTtlMs = resolveWarmVncIdleTtlMs(deps, env);
    if (warmIdleTtlMs <= 0) {
      run('xset', ['-display', display, 'dpms', 'force', 'on']).once('error', () => {});
      const port = await (deps.freePort ?? ephemeralPort)();
      const child = run(VNC_BINARY, [
        '-display',
        display,
        '-localhost',
        '-nopw',
        '-noxdamage',
        '-once',
        '-rfbport',
        String(port),
        '-q',
      ]);
      let socket: Socket;
      try {
        socket = await openWhenListening(openSocket, port, child, request.signal, sleep);
      } catch (error) {
        terminateVncChild(child);
        throw error;
      }
      socket.once('close', () => terminateVncChild(child));
      return {
        stream: socket,
        close: () => {
          socket.destroy();
          terminateVncChild(child);
        },
      };
    }

    const pool = deps.warmPool ?? defaultWarmDesktopStreamPool;
    const attachToWarmEntry = async (entry: WarmVncEntry): Promise<ComputerScreenConnection> => {
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      entry.activeConnections += 1;
      let socket: Socket;
      try {
        socket = await openWhenListening(
          openSocket,
          entry.port,
          entry.child,
          request.signal,
          sleep,
        );
      } catch (error) {
        entry.activeConnections = Math.max(0, entry.activeConnections - 1);
        throw error;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.activeConnections = Math.max(0, entry.activeConnections - 1);
        if (entry.activeConnections === 0 && pool.get(display) === entry) {
          if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
          const timer = setTimeout(() => {
            if (entry.activeConnections === 0 && pool.get(display) === entry) {
              pool.evict(display, true);
            }
          }, warmIdleTtlMs);
          timer.unref?.();
          entry.idleTimer = timer;
        }
      };
      socket.once('close', release);
      return {
        stream: socket,
        close: () => {
          socket.destroy();
          release();
        },
      };
    };

    const existing = pool.get(display);
    if (existing !== undefined && existing.child.exitCode === null && !existing.child.killed) {
      try {
        return await attachToWarmEntry(existing);
      } catch {
        pool.evict(display, true);
      }
    } else if (existing !== undefined) {
      pool.evict(display, false);
    }

    run('xset', ['-display', display, 'dpms', 'force', 'on']).once('error', () => {});
    const port = await (deps.freePort ?? ephemeralPort)();
    const child = run(VNC_BINARY, [
      '-display',
      display,
      '-localhost',
      '-nopw',
      '-noxdamage',
      '-forever',
      '-shared',
      '-rfbport',
      String(port),
      '-q',
    ]);
    const entry: WarmVncEntry = {
      display,
      port,
      child,
      activeConnections: 0,
      idleTimer: null,
    };
    pool.set(display, entry);
    child.once('exit', () => {
      if (pool.get(display) === entry) {
        pool.evict(display, false);
      }
    });
    try {
      return await attachToWarmEntry(entry);
    } catch (error) {
      pool.evict(display, true);
      throw error;
    }
  }

  if (platform === 'darwin') {
    throwIfAborted(request.signal);
    const vncPassword = await awaitWithAbort(
      resolveLocalVncPassword({
        ...(deps.macVncPassword !== undefined ? { explicitPassword: deps.macVncPassword } : {}),
        env,
        ...(deps.cairnHome !== undefined ? { cairnHome: deps.cairnHome } : {}),
      }),
      request.signal,
    );
    throwIfAborted(request.signal);
    const explicitArdUsername = deps.macArdUsername ?? env.CAIRN_MAC_ARD_USERNAME;
    const unlockCreds =
      explicitArdUsername !== undefined && explicitArdUsername !== '' && vncPassword !== undefined
        ? undefined
        : await awaitWithAbort(
            loadMacUnlockCredentials({
              platform,
              ...(deps.macUnlockServiceName !== undefined
                ? { serviceName: deps.macUnlockServiceName }
                : {}),
            }),
            request.signal,
          );
    throwIfAborted(request.signal);
    const password =
      explicitArdUsername !== undefined && explicitArdUsername !== '' && vncPassword !== undefined
        ? vncPassword
        : (unlockCreds?.password ?? vncPassword);
    const ardUsername =
      explicitArdUsername !== undefined && explicitArdUsername !== ''
        ? explicitArdUsername
        : unlockCreds?.username;
    const streamMode = negotiateMacScreenCapture({
      platform,
      screencapturekitAvailable: false,
      screenRecordingGranted: true,
      viewerSupportsWebCodecs: false,
    });
    const openSocket = deps.openSocket;
    if (streamMode.pictureBackend === 'vnc') {
      return await connectMacVncStream({
        host: deps.macVncHost ?? MAC_SCREEN_SHARING_HOST,
        port: deps.macVncPort ?? MAC_SCREEN_SHARING_PORT,
        ...(password !== undefined ? { password } : {}),
        ...(ardUsername !== undefined && ardUsername !== '' ? { ardUsername } : {}),
        signal: request.signal,
        ...(openSocket !== undefined ? { openSocket: (targetPort) => openSocket(targetPort) } : {}),
      });
    }
  }

  if (platform === 'win32') {
    throwIfAborted(request.signal);
    const streamMode = negotiateWindowsScreenCapture({
      platform,
      dxgiAvailable: true,
      wgcAvailable: true,
      viewerSupportsWebCodecs: true,
    });
    if (streamMode.pictureBackend === 'dxgi' || streamMode.pictureBackend === 'wgc') {
      return await createWindowsDesktopStream({
        signal: request.signal,
        ...(deps.windowsCaptureSource !== undefined
          ? { captureSource: deps.windowsCaptureSource }
          : {}),
      });
    }
  }

  throw new Error(`the desktop stream is unavailable on ${platform}`);
}
