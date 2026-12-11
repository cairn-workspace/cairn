import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createServer, connect as netConnect, type Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import type { ComputerScreenRequest, MachineDesktop } from '@cairn/shared';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';

const VNC_BINARY = 'x11vnc';
const READY_TIMEOUT_MS = 5_000;
const READY_POLL_MS = 100;

export interface DesktopStreamDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  hasBinary?: (name: string) => boolean;
  freePort?: () => Promise<number>;
  spawnProcess?: (command: string, args: readonly string[]) => ChildProcess;
  openSocket?: (port: number) => Socket;
  sleep?: (ms: number) => Promise<void>;
}

function onPath(name: string, env: NodeJS.ProcessEnv): boolean {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

function displayOf(env: NodeJS.ProcessEnv): string | undefined {
  const display = env.DISPLAY;
  return display !== undefined && display !== '' ? display : undefined;
}

/** What this runner can stream of its own desktop, with a typed reason when it cannot. */
export function probeDesktop(deps: DesktopStreamDeps = {}): MachineDesktop {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== 'linux') return { ready: false, reason: 'unsupported-platform' };
  if (displayOf(env) === undefined) return { ready: false, reason: 'no-display' };
  const has = deps.hasBinary ?? ((name: string) => onPath(name, env));
  if (!has(VNC_BINARY)) return { ready: false, reason: 'no-vnc-server' };
  return { ready: true };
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

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

/**
 * Serves this runner's own desktop as raw RFB bytes for one channel. A `view` channel starts the
 * server read-only, so the daemon refuses input no matter what the viewer sends. The server
 * listens on loopback only and exits with the channel.
 */
export async function connectDesktopScreen(
  request: Pick<ComputerScreenRequest, 'kind'> & { signal: AbortSignal },
  deps: DesktopStreamDeps = {},
): Promise<ComputerScreenConnection> {
  const env = deps.env ?? process.env;
  const probe = probeDesktop(deps);
  if (!probe.ready) throw new Error(`the desktop is unavailable (${probe.reason})`);
  if (request.kind === 'terminal') throw new Error('the desktop has no terminal');
  const display = displayOf(env);
  if (display === undefined) throw new Error('the desktop is unavailable (no-display)');
  const run =
    deps.spawnProcess ?? ((command, args) => spawn(command, [...args], { stdio: 'ignore' }));
  // A sleeping display shows black; waking it is best effort and never blocks the stream.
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
    ...(request.kind === 'view' ? ['-viewonly'] : []),
  ]);
  let socket: Socket;
  try {
    socket = await openWhenListening(
      deps.openSocket ?? ((target) => netConnect(target, '127.0.0.1')),
      port,
      child,
      request.signal,
      deps.sleep ?? sleepMs,
    );
  } catch (error) {
    child.kill();
    throw error;
  }
  socket.once('close', () => child.kill());
  return {
    stream: socket,
    close: () => {
      socket.destroy();
      child.kill();
    },
  };
}
