import { ChildProcess } from 'node:child_process';
import { Socket } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  connectDesktopScreen,
  createWarmDesktopStreamPool,
} from '../src/machine/desktop/desktop-stream-transport.js';
import { DEFAULT_WARM_VNC_IDLE_TTL_MS } from '../src/machine/desktop/desktop-stream-types.js';

function fakeChild(): ChildProcess {
  const child = new ChildProcess();
  let killed = false;
  let exitCode: number | null = null;
  Object.defineProperty(child, 'killed', { get: () => killed, configurable: true });
  Object.defineProperty(child, 'exitCode', { get: () => exitCode, configurable: true });
  child.kill = vi.fn(() => {
    killed = true;
    exitCode = 0;
    child.emit('exit', 0, 'SIGTERM');
    return true;
  });
  return child;
}

function fakeSocket(): Socket {
  const socket = new Socket();
  socket.destroy = vi.fn(() => {
    socket.emit('close', false);
    return socket;
  });
  queueMicrotask(() => socket.emit('connect'));
  return socket;
}

const linux = {
  platform: 'linux' as const,
  env: { DISPLAY: ':0' },
  hasBinary: () => true,
  socketExists: () => true,
};

describe('s277 daemon warm x11vnc idle TTL pool', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('default warm idle TTL sits within 2-5 minutes (120_000..300_000 ms)', () => {
    expect(DEFAULT_WARM_VNC_IDLE_TTL_MS).toBeGreaterThanOrEqual(120_000);
    expect(DEFAULT_WARM_VNC_IDLE_TTL_MS).toBeLessThanOrEqual(300_000);
  });

  test('reconnect within idle TTL reuses the warm x11vnc process instead of cold respawning', async () => {
    vi.useFakeTimers();
    const pool = createWarmDesktopStreamPool();
    const spawned: { command: string; args: readonly string[]; child: ChildProcess }[] = [];
    const openedPorts: number[] = [];

    const makeDeps = () => ({
      ...linux,
      warmPool: pool,
      warmIdleTtlMs: 180_000,
      freePort: async () => 5931 + spawned.length,
      spawnProcess: (command: string, args: readonly string[]) => {
        const child = fakeChild();
        spawned.push({ command, args, child });
        return child;
      },
      openSocket: (port: number) => {
        openedPorts.push(port);
        return fakeSocket();
      },
    });

    const first = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      makeDeps(),
    );
    const vncSpawns1 = spawned.filter((entry) => entry.command === 'x11vnc');
    expect(vncSpawns1).toHaveLength(1);
    expect(vncSpawns1[0]?.args).toEqual(
      expect.arrayContaining(['-localhost', '-forever', '-shared']),
    );
    expect(vncSpawns1[0]?.args).not.toContain('-once');

    await first.close();
    expect(vncSpawns1[0]?.child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(vncSpawns1[0]?.child.kill).not.toHaveBeenCalled();

    const second = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      makeDeps(),
    );
    const vncSpawns2 = spawned.filter((entry) => entry.command === 'x11vnc');
    expect(vncSpawns2).toHaveLength(1);
    expect(openedPorts).toEqual([openedPorts[0], openedPorts[0]]);

    await second.close();
    await vi.advanceTimersByTimeAsync(179_999);
    expect(vncSpawns1[0]?.child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(vncSpawns1[0]?.child.kill).toHaveBeenCalledTimes(1);

    pool.dispose();
  });

  test('pool.dispose() immediately terminates warm x11vnc process and clears idle timers', async () => {
    vi.useFakeTimers();
    const pool = createWarmDesktopStreamPool();
    const children: ChildProcess[] = [];

    const conn = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        warmPool: pool,
        warmIdleTtlMs: 180_000,
        freePort: async () => 5942,
        spawnProcess: (command) => {
          const child = fakeChild();
          if (command === 'x11vnc') children.push(child);
          return child;
        },
        openSocket: () => fakeSocket(),
      },
    );

    await conn.close();
    expect(children[0]?.kill).not.toHaveBeenCalled();

    pool.dispose();
    expect(children[0]?.kill).toHaveBeenCalledTimes(1);
  });
});
