import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { MachineDesktop } from '@cairn/shared';

/** Debian/Ubuntu packages the runner needs to serve its own X11 desktop. */
export const LINUX_DESKTOP_INSTALL_PACKAGES = [
  'xvfb',
  'x11vnc',
  'x11-xserver-utils',
  'procps',
  'openbox',
  'picom',
  'hsetroot',
  'xterm',
  'dbus-user-session',
  'dbus-x11',
  'at-spi2-core',
  'libxkbcommon0',
  'libx11-6',
  'libxi6',
  'libxcb1',
  'libxext6',
  'libxau6',
  'libxdmcp6',
] as const;

/** Installed when the distribution has them; a failure never blocks the desktop. */
export const LINUX_DESKTOP_OPTIONAL_PACKAGES = ['cairo-dock', 'arc-theme'] as const;

export const LINUX_DESKTOP_DEFAULT_DISPLAY = ':0';
export const LINUX_DESKTOP_POLL_MS = 3_000;
export const LINUX_DESKTOP_INSTALL_TIMEOUT_MS = 30_000;
export const LINUX_DESKTOP_ASSETS_DIR = '.local/share/cairn-desktop';

const PACKAGE_ARGS = LINUX_DESKTOP_INSTALL_PACKAGES.join(' ');

/**
 * The exact command the owner can run when passwordless sudo is unavailable. It is idempotent:
 * apt skips installed packages, systemd units are enabled when they exist, and the direct
 * fallback only starts Xvfb/openbox when nothing is running.
 */
export const LINUX_DESKTOP_INSTALL_COMMAND =
  `sudo env DEBIAN_FRONTEND=noninteractive apt-get update && sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${PACKAGE_ARGS} && ` +
  `(sudo loginctl enable-linger "\${USER:-$(id -un)}" 2>/dev/null || true) && ` +
  `(systemctl --user daemon-reload 2>/dev/null && systemctl --user enable --now desktop-display.service desktop-session.service 2>/dev/null || ` +
  `(( [ ! -f /tmp/.X0-lock ] || kill -0 "$(cat /tmp/.X0-lock 2>/dev/null)" 2>/dev/null || rm -f /tmp/.X0-lock /tmp/.X11-unix/X0 ); ` +
  `pgrep -x Xvfb >/dev/null || (setsid Xvfb ${LINUX_DESKTOP_DEFAULT_DISPLAY} -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 &); sleep 1; ` +
  `pgrep -x openbox >/dev/null || (DISPLAY=${LINUX_DESKTOP_DEFAULT_DISPLAY} setsid sh -c 'if [ -x "$HOME/.local/bin/cairn-desktop-session" ]; then exec "$HOME/.local/bin/cairn-desktop-session"; else exec openbox; fi' >/dev/null 2>&1 &)))`;

export const MISSING_SUDO_DETAIL =
  'Passwordless sudo is unavailable; run the install command manually.';

export const UNSUPPORTED_DISTRO_DETAIL = (distro: string): string =>
  `Automatic Linux desktop installation currently supports Debian and Ubuntu (${distro} detected).`;

export const CAIRN_DESKTOP_SESSION_SCRIPT = `#!/bin/sh
# Cairn server desktop: openbox + picom, with Cairo-Dock when it is installed.
if [ -z "$DBUS_SESSION_BUS_ADDRESS" ] && command -v dbus-run-session >/dev/null 2>&1; then
  exec dbus-run-session -- "$0" "$@"
fi
D="$HOME/.local/share/cairn-desktop"
export GTK_THEME=Arc-Dark
if [ -f "$D/wallpaper.png" ]; then
  hsetroot -fill "$D/wallpaper.png"
else
  hsetroot -solid "#1f2430"
fi
openbox &
WM=$!
sleep 1
command -v picom >/dev/null 2>&1 && picom --config "$D/picom.conf" &
command -v cairo-dock >/dev/null 2>&1 && cairo-dock -c &
wait $WM
`;

export const CAIRN_DESKTOP_PICOM_CONF = `backend = "xrender";
vsync = false;
shadow = true;
shadow-radius = 12;
shadow-opacity = 0.35;
corner-radius = 8;
`;

export interface LinuxDesktopExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface LinuxDesktopExecOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface LinuxDesktopDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  home?: string;
  hasBinary?: (name: string) => boolean;
  socketExists?: (path: string) => boolean;
  cleanStaleLock?: (display: string) => boolean;
  readOsRelease?: () => string;
  passwordlessSudo?: () => boolean;
  run?: (
    command: string,
    args: readonly string[],
    options?: LinuxDesktopExecOptions,
  ) => Promise<LinuxDesktopExecResult>;
  spawnDetached?: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => void;
  writeFile?: (path: string, content: string, mode?: number) => void;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  installTimeoutMs?: number;
  onStateChange?: (state: MachineDesktop) => void;
  log?: (line: string) => void;
}

export interface LinuxDesktopController {
  current(): MachineDesktop;
  refresh(): Promise<MachineDesktop>;
  install(): Promise<MachineDesktop>;
  display(): string | undefined;
  dispose(): void;
}

function envOf(deps: LinuxDesktopDeps): NodeJS.ProcessEnv {
  return deps.env ?? process.env;
}

function homeOf(deps: LinuxDesktopDeps): string {
  return deps.home ?? envOf(deps).HOME ?? homedir();
}

function uidOf(deps: LinuxDesktopDeps): number {
  return deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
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

function hasBinaryOf(deps: LinuxDesktopDeps): (name: string) => boolean {
  const env = envOf(deps);
  return deps.hasBinary ?? ((name: string) => onPath(name, env));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Checks whether a local X11 socket is backed by a live X server rather than a stale
 * `/tmp/.X11-unix/X<n>` + `/tmp/.X<n>-lock` pair left behind after `SIGKILL`.
 */
export function isX11SocketLive(
  socketPath: string,
  lockDir = '/tmp',
  pidAlive: (pid: number) => boolean = isPidAlive,
): boolean {
  if (!existsSync(socketPath)) return false;
  const match = /\/X(\d+)$/.exec(socketPath);
  if (match !== null) {
    const lockPath = join(lockDir, `.X${match[1]}-lock`);
    try {
      if (existsSync(lockPath)) {
        const pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
        if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) {
          return false;
        }
      }
    } catch {
      // Best-effort lock inspection; keep socket result if unreadable.
    }
  }
  return true;
}

export function cleanStaleX11Lock(
  display: string,
  options: {
    readonly lockDir?: string;
    readonly socketDir?: string;
    readonly pidAlive?: (pid: number) => boolean;
  } = {},
): boolean {
  const match = /^:(\d+)(?:\.\d+)?$/.exec(display.trim());
  if (match === null) return false;
  const lockDir = options.lockDir ?? '/tmp';
  const socketDir = options.socketDir ?? '/tmp/.X11-unix';
  const checkPid = options.pidAlive ?? isPidAlive;
  const lockPath = join(lockDir, `.X${match[1]}-lock`);
  const socketPath = join(socketDir, `X${match[1]}`);
  try {
    if (!existsSync(lockPath)) return false;
    const pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
    if (Number.isInteger(pid) && pid > 0 && checkPid(pid)) {
      return false;
    }
    rmSync(lockPath, { force: true });
    rmSync(socketPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function socketExistsOf(deps: LinuxDesktopDeps): (path: string) => boolean {
  return deps.socketExists ?? ((socketPath) => isX11SocketLive(socketPath));
}

export interface OsRelease {
  readonly id: string;
  readonly idLike: readonly string[];
  readonly name: string;
  readonly prettyName: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseOsRelease(text: string): OsRelease {
  const fields: Record<string, string> = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    fields[line.slice(0, eq).trim()] = unquote(line.slice(eq + 1));
  }
  return {
    id: (fields.ID ?? '').toLowerCase(),
    idLike: (fields.ID_LIKE ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter((part) => part !== ''),
    name: fields.NAME ?? '',
    prettyName: fields.PRETTY_NAME ?? '',
  };
}

export function isDebianLike(release: OsRelease): boolean {
  return (
    release.id === 'debian' ||
    release.id === 'ubuntu' ||
    release.idLike.includes('debian') ||
    release.idLike.includes('ubuntu')
  );
}

export function distroLabel(release: OsRelease): string {
  return release.prettyName !== ''
    ? release.prettyName
    : release.name !== ''
      ? release.name
      : release.id !== ''
        ? release.id
        : 'unknown Linux distribution';
}

function readOsReleaseOf(deps: LinuxDesktopDeps): OsRelease {
  if (deps.readOsRelease !== undefined) return parseOsRelease(deps.readOsRelease());
  try {
    return parseOsRelease(readFileSync('/etc/os-release', 'utf8'));
  } catch {
    return parseOsRelease('');
  }
}

/** `/tmp/.X11-unix/X<n>` for a local `:n[.s]` display, or null for a remote display name. */
export function x11SocketPath(display: string): string | null {
  const match = /^:(\d+)(?:\.\d+)?$/.exec(display.trim());
  if (match === null) return null;
  return `/tmp/.X11-unix/X${match[1]}`;
}

/**
 * A runner started before any display existed has no `DISPLAY` in its environment. Resolve the
 * configured display first, then fall back to a live local `:0` socket so the same boot can
 * serve a desktop installed later.
 */
export function resolveLinuxDisplay(
  env: NodeJS.ProcessEnv = process.env,
  deps: Pick<LinuxDesktopDeps, 'socketExists'> = {},
): string | undefined {
  const explicit = env.DISPLAY?.trim();
  if (explicit !== undefined && explicit !== '') return explicit;
  const socket = x11SocketPath(LINUX_DESKTOP_DEFAULT_DISPLAY);
  if (socket !== null && socketExistsOf(deps as LinuxDesktopDeps)(socket)) {
    return LINUX_DESKTOP_DEFAULT_DISPLAY;
  }
  return undefined;
}

function displayRunning(display: string, deps: LinuxDesktopDeps): boolean {
  const socket = x11SocketPath(display);
  if (socket === null) return true;
  return socketExistsOf(deps)(socket);
}

let passwordlessSudoCache: boolean | undefined;

function defaultPasswordlessSudo(): boolean {
  if (passwordlessSudoCache !== undefined) return passwordlessSudoCache;
  try {
    execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 3_000 });
    passwordlessSudoCache = true;
  } catch {
    passwordlessSudoCache = false;
  }
  return passwordlessSudoCache;
}

function desktopPackagesInstalled(deps: LinuxDesktopDeps): boolean {
  const has = hasBinaryOf(deps);
  return has('Xvfb') && has('x11vnc') && has('openbox');
}

function installMetadata(deps: LinuxDesktopDeps): {
  readonly release: OsRelease;
  readonly supported: boolean;
  readonly packagesInstalled: boolean;
  readonly canInstall: boolean;
  readonly auto: boolean;
  readonly install: NonNullable<MachineDesktop['install']>;
} {
  const release = readOsReleaseOf(deps);
  const supported = isDebianLike(release);
  const packagesInstalled = desktopPackagesInstalled(deps);
  const canInstall = uidOf(deps) === 0 || (deps.passwordlessSudo ?? defaultPasswordlessSudo)();
  const auto = supported && (packagesInstalled || canInstall);
  return {
    release,
    supported,
    packagesInstalled,
    canInstall,
    auto,
    install: auto ? { auto: true } : { auto: false, command: LINUX_DESKTOP_INSTALL_COMMAND },
  };
}

/** What this Linux runner can stream of its own desktop right now. */
export function probeLinuxDesktop(deps: LinuxDesktopDeps = {}): MachineDesktop {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return { ready: false, reason: 'unsupported-platform' };
  const env = envOf(deps);
  const display = resolveLinuxDisplay(env, deps);
  const has = hasBinaryOf(deps);
  const ready =
    display !== undefined && displayRunning(display, deps) && has('x11vnc') && has('openbox');
  if (ready) return { ready: true };
  return { ready: false, reason: 'not-installed', install: installMetadata(deps).install };
}

export function desktopDisplayUnit(display: string, xvfbPath = '/usr/bin/Xvfb'): string {
  const socket = x11SocketPath(display) ?? '/tmp/.X11-unix/X0';
  const match = /^:(\d+)(?:\.\d+)?$/.exec(display.trim());
  const lock = match !== null ? `/tmp/.X${match[1]}-lock` : '/tmp/.X0-lock';
  return `[Unit]
Description=Cairn desktop display (Xvfb ${display})

[Service]
ExecStartPre=/bin/sh -c '[ ! -f ${lock} ] || kill -0 "$(cat ${lock} 2>/dev/null)" 2>/dev/null || rm -f ${lock} ${socket}'
ExecStart=${xvfbPath} ${display} -screen 0 1920x1080x24 -nolisten tcp
ExecStartPost=/bin/sh -c 'until [ -S ${socket} ]; do sleep 0.2; done'
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function desktopSessionUnit(display: string): string {
  return `[Unit]
Description=Cairn desktop session (openbox on ${display})
Requires=desktop-display.service
After=desktop-display.service dbus.socket

[Service]
Environment=DISPLAY=${display}
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus
Environment=XDG_SESSION_TYPE=x11
ExecStart=%h/.local/bin/cairn-desktop-session
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}

function defaultRun(
  command: string,
  args: readonly string[],
  options: LinuxDesktopExecOptions = {},
): Promise<LinuxDesktopExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 4 * 1024 * 1024,
        ...(options.env !== undefined ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        const status =
          error === null
            ? 0
            : typeof (error as NodeJS.ErrnoException).code === 'number'
              ? Number((error as NodeJS.ErrnoException).code)
              : 1;
        resolve({
          status,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (error?.message ?? ''),
        });
      },
    );
  });
}

function defaultSpawnDetached(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): void {
  const child = spawn(command, [...args], { detached: true, stdio: 'ignore', env });
  child.unref();
}

function defaultWriteFile(filePath: string, content: string, mode?: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { encoding: 'utf8', mode });
  if (mode !== undefined) chmodSync(filePath, mode);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function currentUsername(): string | undefined {
  try {
    const name = userInfo().username;
    return name !== '' ? name : undefined;
  } catch {
    return undefined;
  }
}

export function createLinuxDesktopController(deps: LinuxDesktopDeps = {}): LinuxDesktopController {
  const env = envOf(deps);
  const home = homeOf(deps);
  const display = resolveLinuxDisplay(env, deps) ?? LINUX_DESKTOP_DEFAULT_DISPLAY;
  const run = deps.run ?? defaultRun;
  const spawnDetached = deps.spawnDetached ?? defaultSpawnDetached;
  const write = deps.writeFile ?? defaultWriteFile;
  const sleep = deps.sleep ?? defaultSleep;
  const pollIntervalMs = deps.pollIntervalMs ?? LINUX_DESKTOP_POLL_MS;
  const installTimeoutMs = deps.installTimeoutMs ?? LINUX_DESKTOP_INSTALL_TIMEOUT_MS;
  const log = deps.log ?? (() => {});

  let phase: 'idle' | 'installing' | 'failed' = 'idle';
  let failureDetail: string | undefined;
  let disposing = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let installPromise: Promise<MachineDesktop> | null = null;
  let lastSnapshot: string | null = null;

  const stateWithFailure = (): MachineDesktop => {
    const probe = probeLinuxDesktop(deps);
    if (probe.ready) return probe;
    return {
      ready: false,
      reason: 'install-failed',
      ...(failureDetail !== undefined ? { detail: failureDetail } : {}),
      ...(probe.install !== undefined ? { install: probe.install } : {}),
    };
  };

  const current = (): MachineDesktop => {
    if (phase === 'installing') return { ready: false, reason: 'installing' };
    const probe = probeLinuxDesktop(deps);
    if (probe.ready) {
      phase = 'idle';
      failureDetail = undefined;
      return probe;
    }
    return phase === 'failed' ? stateWithFailure() : probe;
  };

  const stopPoll = (): void => {
    if (pollTimer === undefined) return;
    clearInterval(pollTimer);
    pollTimer = undefined;
  };

  const publish = (state: MachineDesktop): void => {
    const snapshot = JSON.stringify(state);
    if (snapshot === lastSnapshot) return;
    lastSnapshot = snapshot;
    deps.onStateChange?.(state);
  };

  const poll = (): void => {
    if (disposing || phase === 'installing') return;
    const next = current();
    if (next.ready) stopPoll();
    publish(next);
  };

  const schedulePoll = (): void => {
    if (disposing || pollTimer !== undefined) return;
    if (phase === 'installing' || current().ready) return;
    pollTimer = setInterval(poll, pollIntervalMs);
    pollTimer.unref?.();
  };

  const systemdUserBusAvailable = (): boolean => {
    const uid = uidOf(deps);
    const runtimeDir = env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
    return socketExistsOf(deps)(join(runtimeDir, 'bus'));
  };

  const writeDesktopFiles = (): void => {
    const assets = join(home, LINUX_DESKTOP_ASSETS_DIR);
    write(
      join(home, '.local', 'bin', 'cairn-desktop-session'),
      CAIRN_DESKTOP_SESSION_SCRIPT,
      0o755,
    );
    write(join(assets, 'picom.conf'), CAIRN_DESKTOP_PICOM_CONF);
    write(
      join(home, '.config', 'systemd', 'user', 'desktop-display.service'),
      desktopDisplayUnit(display),
    );
    write(
      join(home, '.config', 'systemd', 'user', 'desktop-session.service'),
      desktopSessionUnit(display),
    );
  };

  const startWithSystemd = async (): Promise<boolean> => {
    const reload = await run('systemctl', ['--user', 'daemon-reload'], { env, timeoutMs: 20_000 });
    if (reload.status !== 0) return false;
    const enabled = await run(
      'systemctl',
      ['--user', 'enable', '--now', 'desktop-display.service', 'desktop-session.service'],
      { env, timeoutMs: 30_000 },
    );
    if (enabled.status !== 0) return false;
    const user = env.USER ?? env.LOGNAME ?? currentUsername();
    if (user !== undefined && user !== '') {
      await run('loginctl', ['enable-linger', user], { env, timeoutMs: 10_000 }).catch(() => {
        /* linger is only needed to keep the user bus across logout */
      });
    }
    return true;
  };

  const startDirectly = async (): Promise<void> => {
    if (!displayRunning(display, deps)) {
      const cleanLock = deps.cleanStaleLock ?? ((d: string) => cleanStaleX11Lock(d));
      cleanLock(display);
      spawnDetached('Xvfb', [display, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], {
        ...env,
        DISPLAY: display,
      });
    }
    const openbox = await run('pgrep', ['-x', 'openbox'], { env, timeoutMs: 5_000 });
    if (openbox.status !== 0) {
      spawnDetached(join(home, '.local', 'bin', 'cairn-desktop-session'), [], {
        ...env,
        DISPLAY: display,
      });
    }
  };

  const waitForDesktop = async (): Promise<boolean> => {
    const deadline = Date.now() + installTimeoutMs;
    for (;;) {
      const probe = probeLinuxDesktop(deps);
      if (probe.ready) return true;
      if (Date.now() >= deadline) return false;
      await sleep(100);
    }
  };

  const installPackages = async (): Promise<LinuxDesktopExecResult> => {
    const sudo = uidOf(deps) === 0 ? [] : ['sudo', '-n'];
    const prefix = [...sudo, 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get'];
    const update = await run(prefix[0] ?? 'apt-get', prefix.slice(1).concat('update'), {
      env,
      timeoutMs: 120_000,
    });
    if (update.status !== 0) return update;
    const installed = await run(
      prefix[0] ?? 'apt-get',
      [
        ...prefix.slice(1),
        'install',
        '-y',
        '--no-install-recommends',
        ...LINUX_DESKTOP_INSTALL_PACKAGES,
      ],
      { env, timeoutMs: 300_000 },
    );
    if (installed.status !== 0) return installed;
    // Optional visual extras: a missing package must not fail the install.
    await run(
      prefix[0] ?? 'apt-get',
      [
        ...prefix.slice(1),
        'install',
        '-y',
        '--no-install-recommends',
        ...LINUX_DESKTOP_OPTIONAL_PACKAGES,
      ],
      { env, timeoutMs: 300_000 },
    ).catch(() => undefined);
    return installed;
  };

  const runInstall = async (): Promise<MachineDesktop> => {
    if (probeLinuxDesktop(deps).ready) {
      phase = 'idle';
      failureDetail = undefined;
      return { ready: true };
    }
    phase = 'installing';
    failureDetail = undefined;
    stopPoll();
    deps.onStateChange?.({ ready: false, reason: 'installing' });

    const metadata = installMetadata(deps);
    if (!metadata.supported) {
      phase = 'failed';
      failureDetail = UNSUPPORTED_DISTRO_DETAIL(distroLabel(metadata.release));
      const failed = current();
      deps.onStateChange?.(failed);
      return failed;
    }

    writeDesktopFiles();

    if (!metadata.packagesInstalled) {
      if (!metadata.canInstall) {
        phase = 'failed';
        failureDetail = MISSING_SUDO_DETAIL;
        const failed = current();
        deps.onStateChange?.(failed);
        return failed;
      }
      const installed = await installPackages();
      if (installed.status !== 0) {
        phase = 'failed';
        failureDetail =
          installed.stderr.trim() !== ''
            ? installed.stderr.trim().slice(0, 400)
            : `apt-get exited with status ${String(installed.status)}`;
        log(`desktop install failed: ${failureDetail}`);
        const failed = current();
        deps.onStateChange?.(failed);
        return failed;
      }
    }

    if (systemdUserBusAvailable()) {
      const started = await startWithSystemd();
      if (!started) await startDirectly();
    } else {
      // Containers and other hosts without a user systemd bus still get the same desktop:
      // write the boot-persistent units above, then start the daemons directly.
      await startDirectly();
    }

    if (!(await waitForDesktop())) {
      phase = 'failed';
      failureDetail = `The Linux desktop did not start on ${display} (Xvfb socket or x11vnc/openbox missing).`;
      log(`desktop install failed: ${failureDetail}`);
      const failed = current();
      deps.onStateChange?.(failed);
      return failed;
    }

    phase = 'idle';
    failureDetail = undefined;
    const ready: MachineDesktop = { ready: true };
    deps.onStateChange?.(ready);
    return ready;
  };

  const install = (): Promise<MachineDesktop> => {
    if (installPromise !== null) return installPromise;
    const promise = runInstall().finally(() => {
      if (installPromise === promise) installPromise = null;
      schedulePoll();
    });
    installPromise = promise;
    return promise;
  };

  const refresh = async (): Promise<MachineDesktop> => {
    const next = current();
    publish(next);
    if (next.ready) stopPoll();
    else schedulePoll();
    return next;
  };

  // A runner that boots before its desktop exists keeps watching the X socket so the owner's
  // manual install command turns into an immediate presence update without a restart.
  lastSnapshot = JSON.stringify(current());
  schedulePoll();

  return {
    current,
    refresh,
    install,
    display: () => resolveLinuxDisplay(env, deps),
    dispose: () => {
      disposing = true;
      stopPoll();
    },
  };
}
