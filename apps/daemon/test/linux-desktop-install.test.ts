import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineDesktop } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  CAIRN_DESKTOP_PICOM_CONF,
  CAIRN_DESKTOP_SESSION_SCRIPT,
  cleanStaleX11Lock,
  createLinuxDesktopController,
  desktopDisplayUnit,
  desktopSessionUnit,
  distroLabel,
  isDebianLike,
  isX11SocketLive,
  LINUX_DESKTOP_INSTALL_COMMAND,
  LINUX_DESKTOP_INSTALL_PACKAGES,
  LINUX_DESKTOP_OPTIONAL_PACKAGES,
  type LinuxDesktopDeps,
  type LinuxDesktopExecResult,
  MISSING_SUDO_DETAIL,
  parseOsRelease,
  probeLinuxDesktop,
  resolveLinuxDisplay,
  x11SocketPath,
} from '../src/machine/desktop/linux-desktop-install.js';

interface HarnessOptions {
  socket?: boolean;
  binaries?: readonly string[];
  osRelease?: string;
  sudo?: boolean;
  uid?: number;
  systemdBus?: boolean;
  env?: NodeJS.ProcessEnv;
  installStatus?: number;
}

interface Harness {
  state: {
    socket: boolean;
    binaries: Set<string>;
    commands: { command: string; args: string[] }[];
    files: Map<string, string>;
    spawned: { command: string; args: string[] }[];
    states: MachineDesktop[];
  };
  deps: LinuxDesktopDeps;
  controller: ReturnType<typeof createLinuxDesktopController>;
}

const ALL_BINARIES = ['Xvfb', 'x11vnc', 'openbox', 'picom', 'hsetroot', 'xset'];

function harness(options: HarnessOptions = {}): Harness {
  const state: Harness['state'] = {
    socket: options.socket ?? false,
    binaries: new Set(options.binaries ?? []),
    commands: [],
    files: new Map(),
    spawned: [],
    states: [],
  };
  const osRelease = options.osRelease ?? 'ID=debian\nNAME="Debian GNU/Linux"\n';
  const systemdBus = options.systemdBus ?? false;
  const installStatus = options.installStatus ?? 0;

  const ok = (): LinuxDesktopExecResult => ({ status: 0, stdout: '', stderr: '' });
  const deps: LinuxDesktopDeps = {
    platform: 'linux',
    env: options.env ?? { PATH: '/usr/bin' },
    uid: options.uid ?? 1001,
    home: '/home/tester',
    hasBinary: (name) => state.binaries.has(name),
    socketExists: (path) => (path === '/run/user/1001/bus' ? systemdBus : state.socket),
    readOsRelease: () => osRelease,
    passwordlessSudo: () => options.sudo ?? false,
    run: async (command, args) => {
      state.commands.push({ command, args: [...args] });
      if (command === 'pgrep') {
        return { status: state.binaries.has('__openbox-running') ? 0 : 1, stdout: '', stderr: '' };
      }
      if (command === 'systemctl' && args.includes('enable')) {
        state.binaries.add('__openbox-running');
        state.socket = true;
        return ok();
      }
      if (command === 'systemctl' || command === 'loginctl') return ok();
      if (args.includes('install') || args.includes('update')) {
        if (installStatus !== 0) {
          return { status: installStatus, stdout: '', stderr: 'E: unable to install packages' };
        }
        if (args.includes('--no-install-recommends')) {
          state.binaries.add('Xvfb');
          state.binaries.add('x11vnc');
          state.binaries.add('openbox');
        }
        return ok();
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    spawnDetached: (command, args) => {
      state.spawned.push({ command, args: [...args] });
      if (command === 'Xvfb') state.socket = true;
      if (command.endsWith('cairn-desktop-session')) state.binaries.add('__openbox-running');
    },
    writeFile: (path, content) => {
      state.files.set(path, content);
    },
    sleep: async () => {
      state.socket = true;
    },
    pollIntervalMs: 3_000,
    installTimeoutMs: 1_000,
    onStateChange: (next) => {
      state.states.push(next);
    },
  };
  return { state, deps, controller: createLinuxDesktopController(deps) };
}

describe('os-release and display resolution', () => {
  test('parses Debian-family distros and rejects others', () => {
    const debian = parseOsRelease('ID=debian\nNAME="Debian GNU/Linux"\n');
    expect(isDebianLike(debian)).toBe(true);
    expect(distroLabel(debian)).toBe('Debian GNU/Linux');

    const mint = parseOsRelease('ID=linuxmint\nID_LIKE="ubuntu debian"\n');
    expect(isDebianLike(mint)).toBe(true);
    expect(distroLabel(mint)).toBe('linuxmint');

    const fedora = parseOsRelease('ID=fedora\nNAME="Fedora Linux"\nPRETTY_NAME="Fedora Linux 41"');
    expect(isDebianLike(fedora)).toBe(false);
    expect(distroLabel(fedora)).toBe('Fedora Linux 41');
  });

  test('resolves :0 from a live socket when DISPLAY was unset at runner boot', () => {
    expect(resolveLinuxDisplay({}, { socketExists: () => true })).toBe(':0');
    expect(resolveLinuxDisplay({ DISPLAY: ':1' }, { socketExists: () => true })).toBe(':1');
    expect(resolveLinuxDisplay({}, { socketExists: () => false })).toBeUndefined();
    expect(x11SocketPath(':3.0')).toBe('/tmp/.X11-unix/X3');
    expect(x11SocketPath('remote:0')).toBeNull();
  });
});

describe('probeLinuxDesktop', () => {
  test('is ready only with a live socket plus x11vnc and openbox', () => {
    expect(
      probeLinuxDesktop({
        platform: 'linux',
        env: {},
        hasBinary: () => true,
        socketExists: () => true,
      }),
    ).toEqual({ ready: true });
    expect(
      probeLinuxDesktop({
        platform: 'linux',
        env: {},
        hasBinary: (name) => name === 'Xvfb',
        socketExists: () => true,
      }),
    ).toMatchObject({ ready: false, reason: 'not-installed' });
  });

  test('reports unsupported platforms explicitly', () => {
    expect(probeLinuxDesktop({ platform: 'darwin' })).toEqual({
      ready: false,
      reason: 'unsupported-platform',
    });
  });

  test('auto install is offered on Debian with passwordless sudo, and manual otherwise', () => {
    const supported = probeLinuxDesktop({
      platform: 'linux',
      env: {},
      hasBinary: () => false,
      socketExists: () => false,
      readOsRelease: () => 'ID=debian\n',
      uid: 1001,
      passwordlessSudo: () => true,
    });
    expect(supported).toEqual({
      ready: false,
      reason: 'not-installed',
      install: { auto: true },
    });

    const manual = probeLinuxDesktop({
      platform: 'linux',
      env: {},
      hasBinary: () => false,
      socketExists: () => false,
      readOsRelease: () => 'ID=debian\n',
      uid: 1001,
      passwordlessSudo: () => false,
    });
    expect(manual).toEqual({
      ready: false,
      reason: 'not-installed',
      install: { auto: false, command: LINUX_DESKTOP_INSTALL_COMMAND },
    });
  });

  test('an installed desktop can restart without sudo', () => {
    expect(
      probeLinuxDesktop({
        platform: 'linux',
        env: {},
        hasBinary: (name) => ['Xvfb', 'x11vnc', 'openbox'].includes(name),
        socketExists: () => false,
        readOsRelease: () => 'ID=debian\n',
        uid: 1001,
        passwordlessSudo: () => false,
      }),
    ).toEqual({ ready: false, reason: 'not-installed', install: { auto: true } });
  });
});

describe('Linux desktop install', () => {
  test('reports installing immediately, installs packages, writes files, starts daemons and reports ready', async () => {
    const h = harness({ socket: false, binaries: [], sudo: true });
    const result = await h.controller.install();

    expect(h.state.states[0]).toEqual({ ready: false, reason: 'installing' });
    expect(result).toEqual({ ready: true });
    expect(h.state.states).toContainEqual({ ready: true });

    const install = h.state.commands.find((entry) => entry.args.includes('install'));
    expect(install?.args).toEqual(
      expect.arrayContaining(['-y', '--no-install-recommends', ...LINUX_DESKTOP_INSTALL_PACKAGES]),
    );
    expect(
      h.state.commands.some((entry) =>
        LINUX_DESKTOP_OPTIONAL_PACKAGES.every((pkg) => entry.args.includes(pkg)),
      ),
    ).toBe(true);
    expect(h.state.commands.some((entry) => entry.args.includes('update'))).toBe(true);

    expect(h.state.files.get('/home/tester/.local/bin/cairn-desktop-session')).toBe(
      CAIRN_DESKTOP_SESSION_SCRIPT,
    );
    expect(h.state.files.get('/home/tester/.local/share/cairn-desktop/picom.conf')).toBe(
      CAIRN_DESKTOP_PICOM_CONF,
    );
    expect(h.state.files.get('/home/tester/.config/systemd/user/desktop-display.service')).toBe(
      desktopDisplayUnit(':0'),
    );
    expect(h.state.files.get('/home/tester/.config/systemd/user/desktop-session.service')).toBe(
      desktopSessionUnit(':0'),
    );
    expect(h.state.spawned.map((entry) => entry.command)).toContain('Xvfb');
    expect(h.state.spawned.map((entry) => entry.command)).toContain(
      '/home/tester/.local/bin/cairn-desktop-session',
    );
  });

  test('uses the user systemd bus and linger when it is available', async () => {
    const h = harness({ socket: false, binaries: ALL_BINARIES, sudo: true, systemdBus: true });
    const result = await h.controller.install();

    expect(result).toEqual({ ready: true });
    expect(h.state.commands.some((entry) => entry.args.includes('daemon-reload'))).toBe(true);
    expect(
      h.state.commands.some(
        (entry) =>
          entry.command === 'systemctl' &&
          entry.args.includes('enable') &&
          entry.args.includes('desktop-display.service') &&
          entry.args.includes('desktop-session.service'),
      ),
    ).toBe(true);
    expect(
      h.state.commands.some(
        (entry) => entry.command === 'loginctl' && entry.args.includes('enable-linger'),
      ),
    ).toBe(true);
    expect(h.state.spawned).toHaveLength(0);
  });

  test('a second install while healthy is an idempotent no-op', async () => {
    const h = harness({ socket: false, binaries: ALL_BINARIES, sudo: true });
    await h.controller.install();
    h.state.commands.length = 0;
    h.state.spawned.length = 0;

    await expect(h.controller.install()).resolves.toEqual({ ready: true });
    expect(h.state.commands).toHaveLength(0);
    expect(h.state.spawned).toHaveLength(0);
    expect(h.controller.current()).toEqual({ ready: true });
  });

  test('restarts Xvfb and the session after Xvfb was killed, without sudo', async () => {
    const h = harness({
      socket: true,
      binaries: ALL_BINARIES,
      sudo: false,
      uid: 1001,
    });
    expect(h.controller.current()).toEqual({ ready: true });
    h.state.socket = false;
    h.state.commands.length = 0;
    h.state.spawned.length = 0;

    await expect(h.controller.install()).resolves.toEqual({ ready: true });
    expect(h.state.commands.some((entry) => entry.args.includes('install'))).toBe(false);
    expect(h.state.spawned.map((entry) => entry.command)).toContain('Xvfb');
    expect(h.state.spawned.map((entry) => entry.command)).toContain(
      '/home/tester/.local/bin/cairn-desktop-session',
    );
  });

  test('an unsupported distro reaches install-failed with the detected name', async () => {
    const h = harness({
      socket: false,
      binaries: [],
      sudo: true,
      osRelease: 'ID=fedora\nPRETTY_NAME="Fedora Linux 41 (Workstation)"\n',
    });
    const result = await h.controller.install();

    expect(h.state.states[0]).toEqual({ ready: false, reason: 'installing' });
    expect(result).toMatchObject({
      ready: false,
      reason: 'install-failed',
      detail: expect.stringContaining('Fedora Linux 41'),
    });
    expect(result.detail).toContain('Debian and Ubuntu');
    expect(h.state.commands.some((entry) => entry.args.includes('install'))).toBe(false);
    expect(h.controller.current()).toMatchObject({ ready: false, reason: 'install-failed' });
  });

  test('without passwordless sudo and without packages, install-failed keeps the manual command', async () => {
    const h = harness({ socket: false, binaries: [], sudo: false, uid: 1001 });
    const result = await h.controller.install();

    expect(h.state.states[0]).toEqual({ ready: false, reason: 'installing' });
    expect(result).toMatchObject({
      ready: false,
      reason: 'install-failed',
      detail: MISSING_SUDO_DETAIL,
      install: { auto: false, command: LINUX_DESKTOP_INSTALL_COMMAND },
    });
    expect(h.state.commands.some((entry) => entry.args.includes('install'))).toBe(false);
  });

  test('reports install-failed with apt stderr when package installation fails', async () => {
    const h = harness({ socket: false, binaries: [], sudo: true, installStatus: 100 });
    const result = await h.controller.install();

    expect(result).toMatchObject({
      ready: false,
      reason: 'install-failed',
      detail: expect.stringContaining('unable to install packages'),
    });
  });
});

describe('Linux desktop watcher', () => {
  test('detects a desktop installed outside the runner and pushes a ready presence update', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ socket: false, binaries: ALL_BINARIES, sudo: false });
      expect(h.controller.current()).toMatchObject({ ready: false, reason: 'not-installed' });
      h.state.states.length = 0;

      h.state.socket = true;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.state.states).toContainEqual({ ready: true });

      h.controller.dispose();
      h.state.socket = false;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.state.states.filter((state) => state.ready)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a manual install command is enough for the next refresh to report ready', async () => {
    const h = harness({
      socket: false,
      binaries: ALL_BINARIES,
      sudo: false,
      uid: 1001,
    });
    expect(await h.controller.refresh()).toMatchObject({
      ready: false,
      reason: 'not-installed',
    });

    h.state.socket = true;
    expect(await h.controller.refresh()).toEqual({ ready: true });
    h.controller.dispose();
  });
});

test('the manual install command is one line and covers every required package', () => {
  expect(LINUX_DESKTOP_INSTALL_COMMAND).not.toContain('\n');
  for (const pkg of LINUX_DESKTOP_INSTALL_PACKAGES) {
    expect(LINUX_DESKTOP_INSTALL_COMMAND).toContain(pkg);
  }
  expect(LINUX_DESKTOP_INSTALL_COMMAND).toContain('systemctl --user enable --now');
  expect(LINUX_DESKTOP_INSTALL_COMMAND).toContain('setsid Xvfb :0');
});

test('detects and cleans stale X11 socket and lock left behind by SIGKILLed Xvfb', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-x11-lock-'));
  try {
    const socketPath = join(dir, 'X0');
    const lockPath = join(dir, '.X0-lock');
    writeFileSync(socketPath, '');
    writeFileSync(lockPath, '   9999999\n');

    expect(isX11SocketLive(socketPath, dir, () => false)).toBe(false);
    expect(isX11SocketLive(socketPath, dir, () => true)).toBe(true);

    // Refuses to touch lock while PID is alive
    expect(cleanStaleX11Lock(':0', { lockDir: dir, socketDir: dir, pidAlive: () => true })).toBe(
      false,
    );
    // Cleans stale lock and socket once PID is dead
    expect(cleanStaleX11Lock(':0', { lockDir: dir, socketDir: dir, pidAlive: () => false })).toBe(
      true,
    );
    expect(isX11SocketLive(socketPath, dir, () => true)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
