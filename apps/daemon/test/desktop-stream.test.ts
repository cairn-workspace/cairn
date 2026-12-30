import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Duplex, PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createDesktopController,
  probeDesktop,
  resolveCuaDriverBinary,
  writeSystemClipboard,
} from '../src/machine/desktop/desktop-stream.js';
import {
  parseCuaPermissionsStatus,
  probeMacScreenSharingPort,
} from '../src/machine/desktop/desktop-stream-probe.js';
import {
  connectDesktopScreen,
  createWarmDesktopStreamPool,
} from '../src/machine/desktop/desktop-stream-transport.js';
import type { MacDesktopPermissions } from '../src/machine/desktop/desktop-stream-types.js';
import { LINUX_DESKTOP_INSTALL_COMMAND } from '../src/machine/desktop/linux-desktop-install.js';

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

function asSocket(stream: PassThrough): Socket {
  const duplex: Duplex = stream;
  return duplex as Socket;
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

  test('macOS reports screen-sharing-off when Screen Sharing is unavailable despite granted TCC permissions', () => {
    const res = probeDesktop({
      platform: 'darwin',
      env: {},
      cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
      macScreenSharing: {
        ready: false,
        detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable: connect ECONNREFUSED',
      },
    });
    expect(res).toMatchObject({
      ready: false,
      reason: 'screen-sharing-off',
      detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable: connect ECONNREFUSED',
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
    });
  });

  test('resolveCuaDriverBinary isolates explicit env without HOME and custom darwinAppDirs from host paths', () => {
    const emptyHome = makeTempDir('cairn-cua-isolated-');
    expect(
      resolveCuaDriverBinary({
        platform: 'linux',
        env: { DISPLAY: ':0', PATH: '' },
        cairnHome: emptyHome,
      }),
    ).toBeNull();
    expect(
      resolveCuaDriverBinary({
        platform: 'darwin',
        env: { PATH: '' },
        darwinAppDirs: [],
      }),
    ).toBeNull();
  });

  test('probeMacScreenSharingPort detects listening vs closed loopback VNC ports and controller surfaces screen-sharing-off', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await probeMacScreenSharingPort({ host: '127.0.0.1', port })).toEqual({ ready: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const closed = await probeMacScreenSharingPort({ host: '127.0.0.1', port });
    expect(closed.ready).toBe(false);
    expect(closed.detail).toMatch(/Screen Sharing|unavailable|ECONNREFUSED/i);

    let screenReady = true;
    const onStateChange = vi.fn();
    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-vnc-probe-'),
      platform: 'darwin',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: async () => ({
        accessibility: 'granted',
        screenRecording: 'granted',
      }),
      probeMacScreenSharing: async () =>
        screenReady
          ? { ready: true }
          : { ready: false, detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable' },
      onStateChange,
    });
    try {
      expect(await ctrl.refresh()).toMatchObject({ ready: true });
      screenReady = false;
      expect(await ctrl.refresh()).toMatchObject({ ready: true });
      await new Promise((r) => setTimeout(r, 5));
      expect(ctrl.current()).toMatchObject({ ready: true });
    } finally {
      await ctrl.close();
    }

    const ctrlOff = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-vnc-off-'),
      platform: 'darwin',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: async () => ({
        accessibility: 'granted',
        screenRecording: 'granted',
      }),
      probeMacScreenSharing: async () => ({
        ready: false,
        detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable: ECONNREFUSED',
      }),
      onStateChange,
    });
    try {
      expect(await ctrlOff.refresh()).toMatchObject({
        ready: false,
        reason: 'screen-sharing-off',
        detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable: ECONNREFUSED',
      });
      expect(onStateChange).toHaveBeenCalled();
    } finally {
      await ctrlOff.close();
    }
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
  let warmPool = createWarmDesktopStreamPool();

  beforeEach(() => {
    warmPool = createWarmDesktopStreamPool();
  });

  afterEach(() => {
    warmPool.dispose();
  });

  test('a Linux view channel starts a single reusable x11vnc session on loopback without -viewonly', async () => {
    const started: { command: string; args: readonly string[] }[] = [];
    const children: ChildProcess[] = [];
    const socket = new PassThrough();
    const connection = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        warmPool,
        freePort: async () => 5911,
        spawnProcess: (command, args) => {
          started.push({ command, args });
          const child = fakeChild();
          children.push(child);
          return child;
        },
        openSocket: () => {
          queueMicrotask(() => socket.emit('connect'));
          return asSocket(socket);
        },
      },
    );
    const vnc = started.find((entry) => entry.command === 'x11vnc');
    expect(vnc?.args).toEqual(expect.arrayContaining(['-localhost', '-forever', '-shared']));
    expect(vnc?.args).not.toContain('-viewonly');
    expect(vnc?.args).toContain('5911');
    const received = new Promise<Buffer>((resolve) => connection.stream.once('data', resolve));
    socket.write('RFB 003.008\n');
    expect((await received).toString()).toBe('RFB 003.008\n');
    await connection.close();
    expect(children.at(-1)?.kill).not.toHaveBeenCalled();
    warmPool.dispose();
    expect(children.at(-1)?.kill).toHaveBeenCalled();
  });

  test('a Linux control channel allows input and an unavailable desktop refuses to open', async () => {
    const started: (readonly string[])[] = [];
    const socket = new PassThrough();
    await connectDesktopScreen(
      { kind: 'control', signal: new AbortController().signal },
      {
        ...linux,
        warmPool,
        freePort: async () => 5912,
        spawnProcess: (command, args) => {
          if (command === 'x11vnc') started.push(args);
          return fakeChild();
        },
        openSocket: () => {
          queueMicrotask(() => socket.emit('connect'));
          return asSocket(socket);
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
        warmPool,
        env: {},
        freePort: async () => 5913,
        spawnProcess: (command, args) => {
          started.push({ command, args });
          return fakeChild();
        },
        openSocket: () => {
          queueMicrotask(() => socket.emit('connect'));
          return asSocket(socket);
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

  test('macOS pipes 127.0.0.1:5900 Screen Sharing with local RFB handshake', async () => {
    const server = createServer((client) => {
      let step = 0;
      client.write('RFB 003.889\n');
      client.on('data', () => {
        step += 1;
        if (step === 1) {
          client.write(Buffer.from([1, 1]));
        } else if (step === 2) {
          client.write(Buffer.from([0, 0, 0, 0]));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port: fakePort } = server.address() as AddressInfo;

    let connectedPort = 0;
    try {
      const connection = await connectDesktopScreen(
        { kind: 'view', signal: new AbortController().signal },
        {
          platform: 'darwin',
          env: {},
          cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
          macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
          openSocket: (port) => {
            connectedPort = port;
            return createConnection(fakePort, '127.0.0.1');
          },
        },
      );

      expect(connectedPort).toBe(5900);
      const banner = await new Promise<Buffer>((resolve) =>
        connection.stream.once('data', resolve),
      );
      expect(banner.toString('ascii')).toBe('RFB 003.008\n');
      await connection.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('macOS resolves VNC password from cairnHome and explicit macVncPassword', async () => {
    const challenge = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const seenResponses: Buffer[] = [];
    const server = createServer((client) => {
      let step = 0;
      client.write('RFB 003.889\n');
      client.on('data', (chunk) => {
        step += 1;
        if (step === 1) {
          client.write(Buffer.from([1, 2]));
        } else if (step === 2) {
          client.write(challenge);
        } else if (step === 3) {
          seenResponses.push(Buffer.from(chunk));
          client.write(Buffer.from([0, 0, 0, 0]));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port: fakePort } = server.address() as AddressInfo;

    const homeDir = makeTempDir('cairn-mac-vnc-');
    writeFileSync(join(homeDir, 'vnc-password'), 'file-pw\n', 'utf8');

    try {
      const fromFile = await connectDesktopScreen(
        { kind: 'view', signal: new AbortController().signal },
        {
          platform: 'darwin',
          env: {},
          cairnHome: homeDir,
          cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
          macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
          macVncPort: fakePort,
        },
      );
      await fromFile.close();

      const fromExplicit = await connectDesktopScreen(
        { kind: 'view', signal: new AbortController().signal },
        {
          platform: 'darwin',
          env: {},
          cairnHome: homeDir,
          macVncPassword: 'explicit-pw',
          cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
          macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
          macVncPort: fakePort,
        },
      );
      await fromExplicit.close();

      expect(seenResponses).toHaveLength(2);
      expect(seenResponses[0]?.equals(seenResponses[1] ?? Buffer.alloc(0))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('writeSystemClipboard writes UTF-8 via xsel/xclip on linux and skips unsupported platforms', async () => {
    await expect(
      writeSystemClipboard('noop', { platform: 'win32', env: {} }),
    ).resolves.toBeUndefined();

    const binDir = makeTempDir('cairn-clip-bin-');
    const outFile = join(binDir, 'captured.txt');
    const xselPath = join(binDir, 'xsel');
    writeFileSync(
      xselPath,
      `#!/usr/bin/env sh
if [ "$CAIRN_FAIL_XSEL" = "1" ]; then exit 1; fi
printf '%s|' "$DISPLAY" > "${outFile}"
cat >> "${outFile}"
`,
    );
    chmodSync(xselPath, 0o755);
    const xclipPath = join(binDir, 'xclip');
    writeFileSync(
      xclipPath,
      `#!/usr/bin/env sh
printf '%s|' "$DISPLAY" > "${outFile}"
cat >> "${outFile}"
`,
    );
    chmodSync(xclipPath, 0o755);

    await writeSystemClipboard('你好', {
      platform: 'linux',
      env: { PATH: `${binDir}:${process.env.PATH ?? ''}` },
      display: ':99',
    });
    expect(readFileSync(outFile, 'utf8')).toBe(':99|你好');

    await writeSystemClipboard('fallback', {
      platform: 'linux',
      env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, DISPLAY: ':12', CAIRN_FAIL_XSEL: '1' },
    });
    expect(readFileSync(outFile, 'utf8')).toBe(':12|fallback');
  });
});

describe('createWarmDesktopStreamPool child termination guards', () => {
  test('skips SIGTERM when child already exited with exitCode or signalCode', () => {
    const exitedChild = new EventEmitter() as ChildProcess;
    const exitedKill = vi.fn(() => true);
    Object.assign(exitedChild, { exitCode: 0, signalCode: null, kill: exitedKill });

    const signaledChild = new EventEmitter() as ChildProcess;
    const signaledKill = vi.fn(() => true);
    Object.assign(signaledChild, { exitCode: null, signalCode: 'SIGTERM', kill: signaledKill });

    const pool = createWarmDesktopStreamPool({ killGraceMs: 20 });
    pool.set(':1', {
      display: ':1',
      port: 5901,
      child: exitedChild,
      activeConnections: 0,
      idleTimer: null,
    });
    pool.set(':2', {
      display: ':2',
      port: 5902,
      child: signaledChild,
      activeConnections: 0,
      idleTimer: null,
    });

    pool.dispose();

    expect(exitedKill).not.toHaveBeenCalled();
    expect(signaledKill).not.toHaveBeenCalled();
  });

  test('does not send SIGKILL after grace period if child already recorded exitCode or signalCode', async () => {
    const exitedLate = new EventEmitter() as ChildProcess;
    const exitedLateKill = vi.fn((sig?: NodeJS.Signals | number) => {
      if (sig === 'SIGTERM') {
        Object.assign(exitedLate, { exitCode: 0 });
      }
      return true;
    });
    Object.assign(exitedLate, { exitCode: null, signalCode: null, kill: exitedLateKill });

    const signaledLate = new EventEmitter() as ChildProcess;
    const signaledLateKill = vi.fn((sig?: NodeJS.Signals | number) => {
      if (sig === 'SIGTERM') {
        Object.assign(signaledLate, { signalCode: 'SIGTERM' });
      }
      return true;
    });
    Object.assign(signaledLate, { exitCode: null, signalCode: null, kill: signaledLateKill });

    const stuckChild = new EventEmitter() as ChildProcess;
    const stuckKill = vi.fn(() => true);
    Object.assign(stuckChild, { exitCode: null, signalCode: null, kill: stuckKill });

    const pool = createWarmDesktopStreamPool({ killGraceMs: 25 });
    pool.set(':10', {
      display: ':10',
      port: 5910,
      child: exitedLate,
      activeConnections: 0,
      idleTimer: null,
    });
    pool.set(':11', {
      display: ':11',
      port: 5911,
      child: signaledLate,
      activeConnections: 0,
      idleTimer: null,
    });
    pool.set(':12', {
      display: ':12',
      port: 5912,
      child: stuckChild,
      activeConnections: 0,
      idleTimer: null,
    });

    pool.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(exitedLateKill).toHaveBeenCalledTimes(1);
    expect(exitedLateKill).toHaveBeenCalledWith('SIGTERM');
    expect(signaledLateKill).toHaveBeenCalledTimes(1);
    expect(signaledLateKill).toHaveBeenCalledWith('SIGTERM');
    expect(stuckKill).toHaveBeenCalledTimes(2);
    expect(stuckKill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(stuckKill).toHaveBeenNthCalledWith(2, 'SIGKILL');
  });

  test('evict defaults to killing child and clearing idleTimer, and set replaces distinct entries', () => {
    const firstChild = new EventEmitter() as ChildProcess;
    const firstKill = vi.fn(() => true);
    Object.assign(firstChild, { exitCode: null, signalCode: null, kill: firstKill });

    const secondChild = new EventEmitter() as ChildProcess;
    const secondKill = vi.fn(() => true);
    Object.assign(secondChild, { exitCode: null, signalCode: null, kill: secondKill });

    let fired = false;
    const firstTimer = setTimeout(() => {
      fired = true;
    }, 60_000);
    const secondTimer = setTimeout(() => {
      fired = true;
    }, 60_000);

    const pool = createWarmDesktopStreamPool({ killGraceMs: 5000 });
    const firstEntry = {
      display: ':20',
      port: 5920,
      child: firstChild,
      activeConnections: 0,
      idleTimer: firstTimer,
    };
    const secondEntry = {
      display: ':20',
      port: 5921,
      child: secondChild,
      activeConnections: 0,
      idleTimer: secondTimer,
    };

    pool.set(':20', firstEntry);
    pool.set(':20', firstEntry);
    expect(firstKill).not.toHaveBeenCalled();
    expect(firstEntry.idleTimer).toBe(firstTimer);

    pool.set(':20', secondEntry);
    expect(firstKill).toHaveBeenCalledWith('SIGTERM');
    expect(firstEntry.idleTimer).toBeNull();
    expect(pool.get(':20')).toBe(secondEntry);

    pool.evict(':20');
    expect(secondKill).toHaveBeenCalledWith('SIGTERM');
    expect(secondEntry.idleTimer).toBeNull();
    expect(pool.get(':20')).toBeUndefined();
    expect(fired).toBe(false);
  });
});

describe('connectDesktopScreen Linux warm pool lifecycle', () => {
  test('uses one-shot x11vnc when warmIdleTtlMs is zero or non-finite', async () => {
    for (const warmIdleTtlMs of [0, Number.POSITIVE_INFINITY]) {
      const started: { command: string; args: readonly string[] }[] = [];
      const children: ChildProcess[] = [];
      const socket = new PassThrough();
      const connection = await connectDesktopScreen(
        { kind: 'view', signal: new AbortController().signal },
        {
          ...linux,
          warmIdleTtlMs,
          freePort: async () => 5930,
          spawnProcess: (command, args) => {
            started.push({ command, args });
            const child = fakeChild();
            children.push(child);
            return child;
          },
          openSocket: () => {
            queueMicrotask(() => socket.emit('connect'));
            return asSocket(socket);
          },
        },
      );
      const vnc = started.find((entry) => entry.command === 'x11vnc');
      expect(vnc?.args).toContain('-once');
      expect(vnc?.args).not.toContain('-forever');
      await connection.close();
      expect(children.at(-1)?.kill).toHaveBeenCalledWith('SIGTERM');
    }
  });

  test('reuses warm entry, keeps refcount idempotent on double close, clears timers, and evicts after idle TTL', async () => {
    const warmPool = createWarmDesktopStreamPool({ killGraceMs: 5000 });
    const vncChildren: ChildProcess[] = [];
    const deps = {
      ...linux,
      warmPool,
      warmIdleTtlMs: 30,
      freePort: async () => 5931,
      spawnProcess: (command: string) => {
        const child = fakeChild();
        Object.assign(child, { signalCode: null, killed: false });
        if (command === 'x11vnc') vncChildren.push(child);
        return child;
      },
      openSocket: () => {
        const socket = new PassThrough();
        queueMicrotask(() => socket.emit('connect'));
        return asSocket(socket);
      },
    };

    const conn1 = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      deps,
    );
    const conn2 = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      deps,
    );
    expect(vncChildren).toHaveLength(1);
    const entry = warmPool.get(':0');
    expect(entry?.activeConnections).toBe(2);

    await conn1.close();
    await conn1.close();
    conn1.stream.emit('close');
    expect(entry?.activeConnections).toBe(1);
    expect(entry?.idleTimer).toBeNull();

    let sentinelFired = false;
    if (entry) {
      entry.idleTimer = setTimeout(() => {
        sentinelFired = true;
      }, 15);
    }

    await conn2.close();
    expect(entry?.activeConnections).toBe(0);
    expect(entry?.idleTimer).not.toBeNull();

    const conn3 = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      deps,
    );
    expect(vncChildren).toHaveLength(1);
    expect(entry?.activeConnections).toBe(1);
    expect(entry?.idleTimer).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(sentinelFired).toBe(false);
    expect(warmPool.get(':0')).toBe(entry);
    expect(vncChildren[0]?.kill).not.toHaveBeenCalled();

    await conn3.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(warmPool.get(':0')).toBeUndefined();
    expect(vncChildren[0]?.kill).toHaveBeenCalledWith('SIGTERM');
    warmPool.dispose();
  });

  test('evicts and kills broken warm entry on attach failure, and evicts killed stale entry without re-killing', async () => {
    const warmPool = createWarmDesktopStreamPool({ killGraceMs: 5000 });
    const brokenChild = fakeChild();
    Object.assign(brokenChild, { signalCode: null, killed: false });
    warmPool.set(':0', {
      display: ':0',
      port: 5932,
      child: brokenChild,
      activeConnections: 0,
      idleTimer: null,
    });

    const freshChildren: ChildProcess[] = [];
    let attempts = 0;
    const conn = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        warmPool,
        warmIdleTtlMs: 5000,
        freePort: async () => 5933,
        sleep: async () => {},
        spawnProcess: (command) => {
          const child = fakeChild();
          Object.assign(child, { signalCode: null, killed: false });
          if (command === 'x11vnc') freshChildren.push(child);
          return child;
        },
        openSocket: (port) => {
          attempts += 1;
          const socket = new PassThrough();
          queueMicrotask(() => {
            if (port === 5932) {
              brokenChild.emit('exit', 1, null);
              socket.emit('error', new Error('ECONNREFUSED'));
            } else {
              socket.emit('connect');
            }
          });
          return asSocket(socket);
        },
      },
    );
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(brokenChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(freshChildren).toHaveLength(1);
    expect(warmPool.get(':0')?.child).toBe(freshChildren[0]);
    await conn.close();

    const staleChild = fakeChild();
    Object.assign(staleChild, { exitCode: null, signalCode: null, killed: true });
    warmPool.evict(':0', false);
    warmPool.set(':0', {
      display: ':0',
      port: 5934,
      child: staleChild,
      activeConnections: 0,
      idleTimer: null,
    });

    const conn2 = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        warmPool,
        warmIdleTtlMs: 5000,
        freePort: async () => 5935,
        spawnProcess: () => {
          const child = fakeChild();
          Object.assign(child, { signalCode: null, killed: false });
          return child;
        },
        openSocket: () => {
          const socket = new PassThrough();
          queueMicrotask(() => socket.emit('connect'));
          return asSocket(socket);
        },
      },
    );
    expect(staleChild.kill).not.toHaveBeenCalled();
    await conn2.close();
    warmPool.dispose();
  });

  test('evicts entry without killing on child exit, and evicts with kill when fresh attach fails', async () => {
    const warmPool = createWarmDesktopStreamPool({ killGraceMs: 5000 });
    const vncChildren: ChildProcess[] = [];
    const conn = await connectDesktopScreen(
      { kind: 'view', signal: new AbortController().signal },
      {
        ...linux,
        warmPool,
        warmIdleTtlMs: 5000,
        freePort: async () => 5936,
        spawnProcess: (command) => {
          const child = fakeChild();
          Object.assign(child, { signalCode: null, killed: false });
          if (command === 'x11vnc') vncChildren.push(child);
          return child;
        },
        openSocket: () => {
          const socket = new PassThrough();
          queueMicrotask(() => socket.emit('connect'));
          return asSocket(socket);
        },
      },
    );
    expect(warmPool.get(':0')?.child).toBe(vncChildren[0]);
    vncChildren[0]?.emit('exit', 1, null);
    expect(warmPool.get(':0')).toBeUndefined();
    expect(vncChildren[0]?.kill).not.toHaveBeenCalled();
    await conn.close();

    const aborted = new AbortController();
    aborted.abort();
    const failedChildren: ChildProcess[] = [];
    await expect(
      connectDesktopScreen(
        { kind: 'view', signal: aborted.signal },
        {
          ...linux,
          warmPool,
          warmIdleTtlMs: 5000,
          freePort: async () => 5937,
          spawnProcess: (command) => {
            const child = fakeChild();
            Object.assign(child, { signalCode: null, killed: false });
            if (command === 'x11vnc') failedChildren.push(child);
            return child;
          },
          openSocket: () => asSocket(new PassThrough()),
        },
      ),
    ).rejects.toThrow();
    expect(failedChildren).toHaveLength(1);
    expect(failedChildren[0]?.kill).toHaveBeenCalledWith('SIGTERM');
    expect(warmPool.get(':0')).toBeUndefined();
    warmPool.dispose();
  });
});

describe('macOS Screen Sharing probe, binary resolution, and lockscreen polling', () => {
  function makeMacCuaHome(): string {
    const dir = makeTempDir('cairn-mac-cua-');
    const binDir = join(dir, 'Applications', 'CuaDriver.app', 'Contents', 'MacOS');
    const binPath = join(binDir, 'cua-driver');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(binPath, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(binPath, 0o755);
    return dir;
  }

  test('probeMacScreenSharingPort settles once on connect+error and returns ready:false on timeout', async () => {
    const connectSocket = new PassThrough();
    const destroySpy = vi.spyOn(connectSocket, 'destroy');
    const ok = await probeMacScreenSharingPort({
      timeoutMs: 200,
      openSocket: () => {
        queueMicrotask(() => {
          connectSocket.emit('connect');
          connectSocket.emit('error', new Error('late error'));
        });
        return asSocket(connectSocket);
      },
    });
    expect(ok).toEqual({ ready: true });
    expect(destroySpy).toHaveBeenCalledTimes(1);

    const hangSocket = new PassThrough();
    const timedOut = await probeMacScreenSharingPort({
      timeoutMs: 20,
      openSocket: () => asSocket(hangSocket),
    });
    expect(timedOut.ready).toBe(false);
    expect(timedOut.detail).toMatch(/timed out/);
  });

  test('resolveCuaDriverBinary and probeDesktop honor env.HOME, deps.home, darwinAppDirs, and macLockState', () => {
    const fakeHome = makeMacCuaHome();
    const expectedBin = join(
      fakeHome,
      'Applications',
      'CuaDriver.app',
      'Contents',
      'MacOS',
      'cua-driver',
    );

    expect(resolveCuaDriverBinary({ platform: 'darwin', env: { HOME: fakeHome } })).toBe(
      expectedBin,
    );

    const viaHome = probeDesktop({
      platform: 'darwin',
      env: {},
      home: fakeHome,
      macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
      macScreenSharing: { ready: true },
      macLockState: { screenLocked: true, loginWindow: true, autoUnlockConfigured: true },
    });
    expect(viaHome.ready).toBe(true);
    expect(viaHome.screenLocked).toBe(true);
    expect(viaHome.loginWindow).toBe(true);
    expect(viaHome.autoUnlockConfigured).toBe(true);

    const viaAppDirs = probeDesktop({
      platform: 'darwin',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
      macScreenSharing: { ready: true },
      macLockState: { screenLocked: false, loginWindow: false, autoUnlockConfigured: false },
    });
    expect(viaAppDirs.ready).toBe(true);
    expect(viaAppDirs.screenLocked).toBe(false);
    expect(viaAppDirs.loginWindow).toBeUndefined();
    expect(viaAppDirs.autoUnlockConfigured).toBeUndefined();
  });

  test('createDesktopController forwards darwinAppDirs, caches lock state, polls changes, and clears timer on close', async () => {
    const fakeHome = makeMacCuaHome();
    let lock = { screenLocked: false, loginWindow: false };
    let autoUnlock = false;
    const readMacLockscreen = vi.fn(() => ({
      ...lock,
      onConsole: !lock.loginWindow,
      source: 'ioreg' as const,
    }));
    const onStateChange = vi.fn();

    const controller = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-lock-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: true }),
      readMacLockscreen,
      hasMacAutoUnlock: () => autoUnlock,
      lockPollMs: 15,
      idleLockPollMs: 15,
      onStateChange,
    });

    const initial = controller.current();
    expect(initial.screenLocked).toBe(false);
    expect(onStateChange).toHaveBeenCalledTimes(0);
    expect(readMacLockscreen).toHaveBeenCalledTimes(1);

    controller.current();
    expect(readMacLockscreen).toHaveBeenCalledTimes(1);

    await controller.refresh();
    const first = controller.current();
    expect(first.ready).toBe(true);
    expect(first.screenLocked).toBe(false);
    onStateChange.mockClear();

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onStateChange).toHaveBeenCalledTimes(0);

    lock = { screenLocked: true, loginWindow: false };
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(onStateChange).toHaveBeenCalledTimes(1);

    lock = { screenLocked: true, loginWindow: true };
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(onStateChange).toHaveBeenCalledTimes(2);

    autoUnlock = true;
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(onStateChange).toHaveBeenCalledTimes(3);

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    await controller.close();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  test('createDesktopController turns probeMacScreenSharing rejections into screen-sharing-off with fallback detail', async () => {
    const fakeHome = makeMacCuaHome();
    for (const [err, expectedDetail] of [
      [new Error('probe boom'), 'probe boom'],
      [new Error(''), 'macOS Screen Sharing unavailable'],
    ] as const) {
      const ctrl = createDesktopController({
        cairnHome: makeTempDir('cairn-mac-probe-err-'),
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        darwinAppDirs: [join(fakeHome, 'Applications')],
        readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
        probeMacScreenSharing: async () => {
          throw err;
        },
      });
      await ctrl.refresh();
      expect(ctrl.current()).toMatchObject({
        ready: false,
        reason: 'screen-sharing-off',
        detail: expectedDetail,
      });
      await ctrl.close();
    }
  });

  test('createDesktopController.connectScreen forwards hasBinary and ignores VNC errors on linux', async () => {
    const hasBinary = vi.fn(() => false);
    const ctrlMissing = createDesktopController({
      cairnHome: makeTempDir('cairn-linux-conn-missing-'),
      platform: 'linux',
      arch: 'x64',
      env: { DISPLAY: ':99' },
      linuxDeps: { socketExists: () => true },
      hasBinary,
    });
    try {
      await expect(
        ctrlMissing.connectScreen({ kind: 'view', signal: new AbortController().signal }),
      ).rejects.toThrow(/missing-vnc|not-installed/);
      expect(hasBinary).toHaveBeenCalled();
    } finally {
      await ctrlMissing.close();
    }

    const onStateChange = vi.fn();
    const ctrlErr = createDesktopController({
      cairnHome: makeTempDir('cairn-linux-conn-err-'),
      platform: 'linux',
      arch: 'x64',
      env: { DISPLAY: ':99', CAIRN_WARM_VNC_IDLE_MS: '0' },
      linuxDeps: { socketExists: () => true },
      hasBinary: () => true,
      cuaBinaryOverride: '/usr/local/bin/cua-driver',
      onStateChange,
      screenDeps: {
        freePort: async () => 5919,
        sleep: async () => {},
        spawnProcess: () => fakeChild(),
        openSocket: () => {
          throw new Error('VNC port 5900 refused');
        },
      },
    });
    try {
      await expect(
        ctrlErr.connectScreen({ kind: 'view', signal: new AbortController().signal }),
      ).rejects.toThrow('VNC port 5900 refused');
      expect(onStateChange).not.toHaveBeenCalled();
    } finally {
      await ctrlErr.close();
    }
  });

  test('createDesktopController.connectScreen enforces cached macOS permissions and screen-sharing state', async () => {
    const fakeHome = makeMacCuaHome();
    const ctrlPerm = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-conn-perm-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions: async () => ({ accessibility: 'denied', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: true }),
    });
    try {
      await expect(
        ctrlPerm.connectScreen({ kind: 'view', signal: new AbortController().signal }),
      ).rejects.toThrow('the desktop is unavailable (needs-permission)');
    } finally {
      await ctrlPerm.close();
    }

    const ctrlSharingOff = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-conn-off-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: false, detail: 'Screen Sharing off' }),
    });
    try {
      await ctrlSharingOff.refresh();
      await expect(
        ctrlSharingOff.connectScreen({ kind: 'view', signal: new AbortController().signal }),
      ).rejects.toThrow('the desktop is unavailable (screen-sharing-off)');
    } finally {
      await ctrlSharingOff.close();
    }
  });

  test('createDesktopController.connectScreen updates cached macOS screen-sharing status on VNC failure and recovery', async () => {
    const fakeHome = makeMacCuaHome();
    const onFailStateChange = vi.fn();
    const readMacPermissions = vi.fn(async () => ({
      accessibility: 'granted' as const,
      screenRecording: 'granted' as const,
    }));
    const ctrlFail = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-conn-vnc-fail-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions,
      probeMacScreenSharing: async () => ({ ready: true }),
      onStateChange: onFailStateChange,
      screenDeps: {
        openSocket: () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:5900');
        },
      },
    });
    try {
      await ctrlFail.refresh();
      onFailStateChange.mockClear();
      await expect(
        ctrlFail.connectScreen({ kind: 'view', signal: new AbortController().signal }),
      ).rejects.toThrow('ECONNREFUSED 127.0.0.1:5900');
      expect(readMacPermissions).toHaveBeenCalledTimes(1);
      expect(onFailStateChange).toHaveBeenCalledTimes(1);
      expect(ctrlFail.current()).toMatchObject({
        ready: false,
        reason: 'screen-sharing-off',
        detail: 'connect ECONNREFUSED 127.0.0.1:5900',
      });
    } finally {
      await ctrlFail.close();
    }

    let releaseHandshake!: () => void;
    const handshakeGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve;
    });
    let serverConnected!: () => void;
    const serverConnectedPromise = new Promise<void>((resolve) => {
      serverConnected = resolve;
    });
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      sockets.add(client);
      client.once('close', () => sockets.delete(client));
      let step = 0;
      client.on('data', () => {
        step += 1;
        if (step === 1) {
          client.write(Buffer.from([1, 1]));
        } else if (step === 2) {
          client.write(Buffer.from([0, 0, 0, 0]));
        }
      });
      serverConnected();
      void handshakeGate.then(() => {
        client.write('RFB 003.889\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port: fakePort } = server.address() as AddressInfo;

    let openSocketCalls = 0;
    const onRecoverStateChange = vi.fn();
    const ctrlRecover = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-conn-vnc-recover-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: true }),
      onStateChange: onRecoverStateChange,
      screenDeps: {
        openSocket: () => {
          openSocketCalls += 1;
          if (openSocketCalls === 1) return createConnection(fakePort, '127.0.0.1');
          throw new Error('connect ECONNREFUSED 127.0.0.1:5900');
        },
      },
    });
    const pendingConnection = ctrlRecover.connectScreen({
      kind: 'view',
      signal: new AbortController().signal,
    });
    try {
      await serverConnectedPromise;
      await expect(
        ctrlRecover.connectScreen({ kind: 'view', signal: new AbortController().signal }),
      ).rejects.toThrow('ECONNREFUSED 127.0.0.1:5900');
      expect(ctrlRecover.current()).toMatchObject({ ready: false, reason: 'screen-sharing-off' });
      onRecoverStateChange.mockClear();

      releaseHandshake();
      const connection = await pendingConnection;
      expect(onRecoverStateChange).toHaveBeenCalledTimes(1);
      expect(ctrlRecover.current()).toMatchObject({ ready: true });
      await connection.close();
    } finally {
      releaseHandshake();
      await pendingConnection.catch(() => {});
      await ctrlRecover.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('parseCuaPermissionsStatus handles boolean fields, string states, reason trimming, and invalid inputs', () => {
    expect(
      parseCuaPermissionsStatus(
        JSON.stringify({
          accessibility: true,
          screen_recording: false,
          daemon_running: true,
          reason: 'Screen recording disabled',
        }),
      ),
    ).toEqual({
      accessibility: 'granted',
      screenRecording: 'denied',
      daemonRunning: true,
      detail: 'Screen recording disabled',
    });

    expect(
      parseCuaPermissionsStatus(
        JSON.stringify({
          accessibility: 'unknown',
          screen_recording: 'granted',
          reason: '   ',
        }),
      ),
    ).toEqual({
      accessibility: 'unknown',
      screenRecording: 'granted',
    });

    expect(
      parseCuaPermissionsStatus(
        JSON.stringify({
          accessibility: 'invalid',
          screen_recording: 'granted',
        }),
      ),
    ).toBeNull();
  });

  test('createDesktopController defaultReadMacPermissions parses real subprocess JSON, stderr fallback, and timeout', async () => {
    const dir = makeTempDir('cairn-mac-default-perms-');
    const okBin = join(dir, 'cua-ok');
    writeFileSync(
      okBin,
      '#!/bin/sh\necho \'{"accessibility":"granted","screen_recording":"denied","reason":"missing sr"}\'\n',
      'utf8',
    );
    chmodSync(okBin, 0o755);
    const ctrlOk = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-default-ok-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: okBin,
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    try {
      const state = await ctrlOk.refresh();
      expect(state).toMatchObject({
        ready: false,
        reason: 'needs-permission',
        detail: 'missing sr',
        permissions: { accessibility: 'granted', screenRecording: 'denied' },
      });
    } finally {
      await ctrlOk.close();
    }

    const errBin = join(dir, 'cua-err');
    writeFileSync(errBin, '#!/bin/sh\necho "stderr detail" >&2\nexit 1\n', 'utf8');
    chmodSync(errBin, 0o755);
    const ctrlErr = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-default-err-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: errBin,
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    try {
      const state = await ctrlErr.refresh();
      expect(state).toMatchObject({
        ready: false,
        reason: 'needs-permission',
        detail: 'stderr detail',
        permissions: { accessibility: 'unknown', screenRecording: 'unknown' },
      });
    } finally {
      await ctrlErr.close();
    }

    const slowBin = join(dir, 'cua-slow');
    writeFileSync(slowBin, '#!/bin/sh\nsleep 2\n', 'utf8');
    chmodSync(slowBin, 0o755);
    const ctrlSlow = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-default-slow-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: slowBin,
      permissionProbeTimeoutMs: 40,
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    try {
      const state = await ctrlSlow.refresh();
      expect(state).toMatchObject({
        ready: false,
        reason: 'needs-permission',
        detail: 'Timed out reading macOS desktop permission status',
      });
    } finally {
      await ctrlSlow.close();
    }
  });

  test('createDesktopController refreshMacPerms handles rejection messages, timeout retry bypass, and TTL caching', async () => {
    const fakeHome = makeMacCuaHome();
    let mode: 'reject-msg' | 'reject-empty' | 'timeout' | 'ok' = 'reject-msg';
    const readMacPermissions = vi.fn(async (): Promise<MacDesktopPermissions> => {
      if (mode === 'reject-msg') throw new Error('ipc broken');
      if (mode === 'reject-empty') throw new Error('');
      if (mode === 'timeout') {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      return { accessibility: 'granted', screenRecording: 'granted' };
    });
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-refresh-edge-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      permissionProbeTimeoutMs: 30,
      readMacPermissions,
      probeMacScreenSharing: async () => ({ ready: true }),
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    try {
      const first = await ctrl.refresh();
      expect(first.detail).toBe('ipc broken');
      expect(clearTimeoutSpy).toHaveBeenCalled();

      await ctrl.refresh();
      expect(readMacPermissions).toHaveBeenCalledTimes(1);

      mode = 'timeout';
      await ctrl.startDriver();
      await new Promise((resolve) => setTimeout(resolve, 350));
      const callsAfterStartDriver = readMacPermissions.mock.calls.length;
      expect(callsAfterStartDriver).toBeGreaterThanOrEqual(2);

      mode = 'ok';
      const recovered = await ctrl.refresh();
      expect(recovered.ready).toBe(true);
      expect(readMacPermissions.mock.calls.length).toBe(callsAfterStartDriver + 1);
    } finally {
      clearTimeoutSpy.mockRestore();
      await ctrl.close();
    }

    const ctrlEmpty = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-refresh-empty-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions: async () => {
        throw new Error('');
      },
      execCommand: async () => ({ stdout: '', stderr: '' }),
    });
    try {
      const state = await ctrlEmpty.refresh();
      expect(state.detail).toBe('Could not read macOS desktop permission status');
    } finally {
      await ctrlEmpty.close();
    }
  });

  test('createDesktopController auto-start guards against timeout and closed controller', async () => {
    const fakeHome = makeMacCuaHome();
    const execTimedOut = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const ctrlTimeout = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-autostart-timeout-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      permissionProbeTimeoutMs: 25,
      readMacPermissions: async () =>
        await new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                accessibility: 'unknown',
                screenRecording: 'unknown',
                daemonRunning: false,
              }),
            100,
          ),
        ),
      execCommand: execTimedOut,
    });
    try {
      await ctrlTimeout.refresh();
      expect(execTimedOut).not.toHaveBeenCalled();
    } finally {
      await ctrlTimeout.close();
    }

    let resolvePerms!: (perms: MacDesktopPermissions) => void;
    const execClosed = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const ctrlClosed = createDesktopController({
      cairnHome: makeTempDir('cairn-mac-autostart-closed-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      darwinAppDirs: [join(fakeHome, 'Applications')],
      readMacPermissions: () =>
        new Promise((resolve) => {
          resolvePerms = resolve;
        }),
      execCommand: execClosed,
    });
    const pendingRefresh = ctrlClosed.refresh();
    await ctrlClosed.close();
    resolvePerms({ accessibility: 'unknown', screenRecording: 'unknown', daemonRunning: false });
    await pendingRefresh;
    expect(execClosed).not.toHaveBeenCalled();
  });
});
