import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { describe, expect, test, vi } from 'vitest';
import { connectDesktopScreen, probeDesktop } from '../src/desktop/desktop-stream.js';

const linux = { platform: 'linux' as const, env: { DISPLAY: ':0' }, hasBinary: () => true };

describe('desktop probe', () => {
  test('a runner with a display and a VNC server reports ready', () => {
    expect(probeDesktop(linux)).toEqual({ ready: true });
  });
  test('each missing piece is a typed reason', () => {
    expect(probeDesktop({ ...linux, env: {} })).toEqual({ ready: false, reason: 'no-display' });
    expect(probeDesktop({ ...linux, hasBinary: () => false })).toEqual({
      ready: false,
      reason: 'no-vnc-server',
    });
    expect(probeDesktop({ ...linux, platform: 'darwin' })).toEqual({
      ready: false,
      reason: 'unsupported-platform',
    });
  });
});

function fakeChild() {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, { exitCode: null, kill: vi.fn(() => true) });
  return child;
}

describe('desktop stream', () => {
  test('a view channel starts the VNC server read-only on loopback and bridges its bytes', async () => {
    const started: { command: string; args: readonly string[] }[] = [];
    const children: ChildProcess[] = [];
    const socket = new PassThrough();
    const connection = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        freePort: async () => 5911,
        spawnProcess: (command, args) => {
          started.push({ command, args });
          const child = fakeChild();
          children.push(child);
          return child;
        },
        openSocket: () => {
          queueMicrotask(() => socket.emit('connect'));
          return socket as unknown as Socket;
        },
      },
    );
    const vnc = started.find((entry) => entry.command === 'x11vnc');
    expect(vnc?.args).toEqual(expect.arrayContaining(['-localhost', '-viewonly', '-once']));
    expect(vnc?.args).toContain('5911');
    const received = new Promise<Buffer>((resolve) => connection.stream.once('data', resolve));
    socket.write('RFB 003.008\n');
    expect((await received).toString()).toBe('RFB 003.008\n');
    await connection.close();
    expect(children.at(-1)?.kill).toHaveBeenCalled();
  });

  test('a control channel allows input and an unavailable desktop refuses to open', async () => {
    const started: (readonly string[])[] = [];
    const socket = new PassThrough();
    await connectDesktopScreen(
      { kind: 'control', signal: new AbortController().signal },
      {
        ...linux,
        freePort: async () => 5912,
        spawnProcess: (command, args) => {
          if (command === 'x11vnc') started.push(args);
          return fakeChild();
        },
        openSocket: () => {
          queueMicrotask(() => socket.emit('connect'));
          return socket as unknown as Socket;
        },
      },
    );
    expect(started[0]).not.toContain('-viewonly');
    await expect(
      connectDesktopScreen(
        { kind: 'view', signal: new AbortController().signal },
        { ...linux, env: {} },
      ),
    ).rejects.toThrow(/no-display/);
  });
});
