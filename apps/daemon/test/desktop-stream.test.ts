import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  connectDesktopScreen,
  createDesktopController,
  type MacDesktopPermissions,
  probeDesktop,
} from '../src/desktop/desktop-stream.js';
import { LINUX_DESKTOP_INSTALL_COMMAND } from '../src/desktop/linux-desktop-install.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const linux = {
  platform: 'linux' as const,
  env: { DISPLAY: ':0' },
  hasBinary: () => true,
  socketExists: () => true,
  readOsRelease: () => 'ID=debian\n',
  passwordlessSudo: () => true,
  uid: 1001,
  home: '/home/tester',
  cuaBinary: '/tools/cua-driver',
};

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i] ?? 0;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function tinyPngBase64(width = 2, height = 2): string {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  const rawRows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0;
    for (let x = 0; x < width; x += 1) {
      const off = 1 + x * 4;
      row[off] = 0x22;
      row[off + 1] = 0x66;
      row[off + 2] = 0xcc;
      row[off + 3] = 0xff;
    }
    rawRows.push(row);
  }
  const idat = deflateSync(Buffer.concat(rawRows));
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function fakeChild() {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, { exitCode: null, kill: vi.fn(() => true) });
  return child;
}

describe('desktop probe across Linux, macOS, and unsupported platforms', () => {
  test('a Linux runner with display, cua-driver, openbox, and x11vnc reports ready', () => {
    expect(probeDesktop(linux)).toEqual({ ready: true });
  });

  test('Linux reports not-installed with auto install when no X11 socket exists on Debian with passwordless sudo', () => {
    expect(probeDesktop({ ...linux, env: {}, socketExists: () => false })).toEqual({
      ready: false,
      reason: 'not-installed',
      install: { auto: true },
    });
  });

  test('a no-sudo Linux runner without packages offers the exact manual install command', () => {
    expect(
      probeDesktop({
        ...linux,
        env: {},
        socketExists: () => false,
        hasBinary: () => false,
        passwordlessSudo: () => false,
        uid: 1001,
      }),
    ).toEqual({
      ready: false,
      reason: 'not-installed',
      install: { auto: false, command: LINUX_DESKTOP_INSTALL_COMMAND },
    });
  });

  test('Linux reports not-installed with auto install when X11 desktop is ready but cua-driver is absent', () => {
    const res = probeDesktop({
      ...linux,
      cuaBinary: null,
      hasBinary: (name) => name === 'x11vnc' || name === 'openbox' || name === 'Xvfb',
    });
    expect(res).toMatchObject({
      ready: false,
      reason: 'not-installed',
      install: { auto: true },
    });
  });

  test('Linux X11 reports not-installed when x11vnc is absent', () => {
    const res = probeDesktop({ ...linux, hasBinary: (name) => name !== 'x11vnc' });
    expect(res).toMatchObject({
      ready: false,
      reason: 'not-installed',
    });
  });

  test('macOS reports not-installed when CuaDriver.app is missing, needs-permission when TCC grants are missing, and ready when both grants are true', () => {
    expect(
      probeDesktop({
        platform: 'darwin',
        env: {},
        cuaBinary: null,
      }),
    ).toMatchObject({
      ready: false,
      reason: 'not-installed',
      install: { auto: true },
    });

    const missingScreen = probeDesktop({
      platform: 'darwin',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: { accessibility: 'granted', screenRecording: 'denied' },
    });
    expect(missingScreen).toMatchObject({
      ready: false,
      reason: 'needs-permission',
      permissions: { accessibility: 'granted', screenRecording: 'denied' },
    });
    expect(missingScreen.detail).toMatch(/Screen Recording/i);

    const missingBoth = probeDesktop({
      platform: 'darwin',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: { accessibility: 'denied', screenRecording: 'denied' },
    });
    expect(missingBoth).toMatchObject({
      ready: false,
      reason: 'needs-permission',
      permissions: { accessibility: 'denied', screenRecording: 'denied' },
    });
    expect(missingBoth.detail).toMatch(/Accessibility/i);
    expect(missingBoth.detail).toMatch(/Screen Recording/i);

    expect(
      probeDesktop({
        platform: 'darwin',
        env: {},
        cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
        macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
      }),
    ).toMatchObject({
      ready: true,
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      nextStep: null,
    });
  });

  test('unsupported platform still reports unsupported-platform', () => {
    expect(probeDesktop({ platform: 'freebsd' as NodeJS.Platform, env: {} })).toEqual({
      ready: false,
      reason: 'unsupported-platform',
    });
  });
});

describe('DesktopController install & permission-settings lifecycle', () => {
  test('install transitions not-installed -> installing -> ready (or install-failed + detail)', async () => {
    const home = makeTempDir('cairn-desktop-ctrl-');
    const states: unknown[] = [];
    const fakeBinContent = '#!/bin/sh\necho "cua-driver 0.73.7"\n';
    const stageDir = makeTempDir('cua-stage-src-');
    const binSrc = join(stageDir, 'cua-driver');
    writeFileSync(binSrc, fakeBinContent);
    chmodSync(binSrc, 0o755);

    const { execFileSync } = await import('node:child_process');
    const tarPath = join(stageDir, 'cua.tar.gz');
    execFileSync('tar', ['-czf', tarPath, '-C', stageDir, 'cua-driver']);
    const { readFileSync } = await import('node:fs');
    const tarBytes = readFileSync(tarPath);
    const sha256 = createHash('sha256').update(tarBytes).digest('hex');

    const ctrl = createDesktopController({
      cairnHome: home,
      platform: 'linux',
      arch: 'x64',
      env: { DISPLAY: ':0', PATH: '' },
      hasBinary: (name) => name === 'x11vnc' || name === 'openbox' || name === 'Xvfb',
      linuxDeps: {
        socketExists: () => true,
        readOsRelease: () => 'ID=debian\n',
        passwordlessSudo: () => true,
      },
      releaseOverride: {
        version: '0.73.7',
        url: 'https://releases.example/cua-driver.tar.gz',
        sha256,
      },
      fetchImpl: (async () =>
        new Response(tarBytes, {
          status: 200,
          headers: { 'content-length': String(tarBytes.length) },
        })) as typeof fetch,
      onStateChange: () => {
        states.push(ctrl.current());
      },
    });

    expect(ctrl.current()).toMatchObject({ ready: false, reason: 'not-installed' });
    await ctrl.install();
    expect(states[0]).toEqual({ ready: false, reason: 'installing' });
    expect(ctrl.current()).toEqual({ ready: true });
    await ctrl.close();

    const failing = createDesktopController({
      cairnHome: makeTempDir('cairn-desktop-fail-'),
      platform: 'linux',
      arch: 'x64',
      env: { DISPLAY: ':0', PATH: '' },
      hasBinary: (name) => name === 'x11vnc' || name === 'openbox' || name === 'Xvfb',
      linuxDeps: {
        socketExists: () => true,
        readOsRelease: () => 'ID=debian\n',
        passwordlessSudo: () => true,
      },
      releaseOverride: {
        version: '0.73.7',
        url: 'https://releases.example/cua-driver.tar.gz',
        sha256: '0'.repeat(64),
      },
      fetchImpl: (async () =>
        new Response(tarBytes, {
          status: 200,
          headers: { 'content-length': String(tarBytes.length) },
        })) as typeof fetch,
    });
    await failing.install();
    expect(failing.current()).toMatchObject({
      ready: false,
      reason: 'install-failed',
    });
    expect(failing.current().detail).toMatch(/checksum/i);
    await failing.close();
  });

  test('resolveToolDriver injects dynamic :0 DISPLAY on Linux when daemon booted without DISPLAY', async () => {
    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-linux-display-'),
      platform: 'linux',
      arch: 'x64',
      env: { PATH: '/usr/bin' },
      cuaBinaryOverride: '/tools/cua-driver',
      hasBinary: () => true,
      linuxDeps: {
        socketExists: (p) => p === '/tmp/.X11-unix/X0',
      },
    });
    const driver = ctrl.resolveToolDriver();
    expect(driver.unavailableReason).toBeNull();
    expect(driver.binary).toBe('/tools/cua-driver');
    expect(driver.env.DISPLAY).toBe(':0');
    await ctrl.close();
  });

  test('openPermissionSettings on macOS opens the matching System Settings privacy pane without running cua-driver serve', async () => {
    const opened: { cmd: string; args: readonly string[] }[] = [];
    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-perm-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'denied' }),
      execCommand: async (cmd, args) => {
        opened.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
    });
    await ctrl.refresh();
    expect(ctrl.current()).toMatchObject({
      ready: false,
      reason: 'needs-permission',
      permissions: { accessibility: 'granted', screenRecording: 'denied' },
    });
    await ctrl.openPermissionSettings();
    expect(opened).toEqual([
      {
        cmd: '/usr/bin/open',
        args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
      },
    ]);
    expect(opened.some((entry) => entry.args.includes('serve'))).toBe(false);
    await ctrl.close();
  });

  test('macOS polls TCC grants read-only while needs-permission and reports the grant change once', async () => {
    vi.useFakeTimers();
    try {
      let grants: MacDesktopPermissions = { accessibility: 'granted', screenRecording: 'denied' };
      const reads: MacDesktopPermissions[] = [];
      const seen: string[] = [];
      const ctrl = createDesktopController({
        cairnHome: makeTempDir('cairn-mac-poll-'),
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
        permissionPollMs: 3_000,
        readMacPermissions: async () => {
          reads.push(grants);
          return grants;
        },
        execCommand: async () => ({ stdout: '', stderr: '' }),
        onStateChange: () => {
          const state = ctrl.current();
          seen.push(state.ready ? 'ready' : String(state.reason));
        },
      });

      await ctrl.refresh();
      expect(ctrl.current()).toMatchObject({ ready: false, reason: 'needs-permission' });
      expect(reads).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(reads).toHaveLength(2);
      expect(seen).toEqual([]);

      grants = { accessibility: 'granted', screenRecording: 'granted' };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(reads).toHaveLength(3);
      expect(seen).toEqual(['ready']);
      expect(ctrl.current()).toMatchObject({ ready: true });

      await ctrl.close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reads).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('desktop RFB stream & view-only input filtering', () => {
  test('a Linux view channel starts x11vnc read-only on loopback and drops any client input messages', async () => {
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

  test('a Linux control channel allows input and an unavailable desktop refuses to open', async () => {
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
        { ...linux, env: {}, socketExists: () => false },
      ),
    ).rejects.toThrow(/not-installed/);
  });

  test('a runner booted without DISPLAY resolves :0 and passes it to xset and x11vnc', async () => {
    const started: { command: string; args: readonly string[] }[] = [];
    const socket = new PassThrough();
    const connection = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        env: {},
        freePort: async () => 5913,
        spawnProcess: (command, args) => {
          started.push({ command, args });
          return fakeChild();
        },
        openSocket: () => {
          queueMicrotask(() => socket.emit('connect'));
          return socket as unknown as Socket;
        },
      },
    );
    expect(started.find((entry) => entry.command === 'xset')?.args).toEqual([
      '-display',
      ':0',
      'dpms',
      'force',
      'on',
    ]);
    expect(started.find((entry) => entry.command === 'x11vnc')?.args).toEqual(
      expect.arrayContaining(['-display', ':0']),
    );
    await connection.close();
  });

  test('macOS serves standard RFB 3.8 backed by cua-driver and ignores pointer/key events in view mode', async () => {
    const actions: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const pngBase64 = tinyPngBase64(2, 2);
    const connection = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        platform: 'darwin',
        env: {},
        cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
        macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
        captureDesktopFrame: async () => ({
          width: 2,
          height: 2,
          png: Buffer.from(pngBase64, 'base64'),
        }),
        dispatchDesktopInput: async (tool, args) => {
          actions.push({ tool, args });
        },
      },
    );

    const chunks: Buffer[] = [];
    connection.stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    await new Promise((r) => setTimeout(r, 20));
    expect(Buffer.concat(chunks).subarray(0, 12).toString('ascii')).toBe('RFB 003.008\n');

    // Client version -> security type 1 (None) -> ClientInit(shared=1)
    connection.stream.write(Buffer.from('RFB 003.008\n', 'ascii'));
    await new Promise((r) => setTimeout(r, 10));
    connection.stream.write(Buffer.from([1]));
    await new Promise((r) => setTimeout(r, 10));
    connection.stream.write(Buffer.from([1]));
    await new Promise((r) => setTimeout(r, 30));

    // Request FramebufferUpdateRequest (type=3, incremental=0, x=0, y=0, w=2, h=2) + PointerEvent (type=5)
    const fbReq = Buffer.from([3, 0, 0, 0, 0, 0, 0, 2, 0, 2]);
    const pointerEv = Buffer.from([5, 1, 0, 1, 0, 1]);
    connection.stream.write(Buffer.concat([fbReq, pointerEv]));
    await new Promise((r) => setTimeout(r, 40));

    // View mode MUST ignore pointer input
    expect(actions).toEqual([]);
    // ServerInit + FramebufferUpdate must have been sent
    expect(Buffer.concat(chunks).length).toBeGreaterThan(40);
    await connection.close();
  });
});
