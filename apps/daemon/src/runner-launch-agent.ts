import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BRAND, ENV_VARS, MACOS_APP_BUNDLE_ID } from '@cairn/shared';
import {
  type CommandResult,
  type InstallOptions,
  type ServiceHost,
  type ServiceInstall,
  type ServiceManager,
  type ServiceRemoval,
  type ServiceStatus,
  writeServiceFile,
} from './runner-service.js';

const MARKER = '<!-- Managed by cairn start; cairn stop removes it. -->';
const STOP_WAIT_MS = 150_000;

export function runnerAgentLabel(home: string, userHome: string): string {
  const resolved = resolve(home);
  if (resolved === join(userHome, BRAND.homeDirName)) return 'app.cairn.runner';
  return `app.cairn.runner.${createHash('sha256').update(resolved).digest('hex').slice(0, 8)}`;
}

const plistPath = (host: ServiceHost, label: string) =>
  join(host.userHome, 'Library', 'LaunchAgents', `${label}.plist`);

function xml(value: string): string {
  if ([...value].some((char) => char < ' ' && char !== '\t' && char !== '\n' && char !== '\r')) {
    throw new Error(`cannot put a control character in a launchd agent: ${JSON.stringify(value)}`);
  }
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderRunnerPlist(opts: {
  label: string;
  home: string;
  command: readonly string[];
  workingDir: string;
}): string {
  const log = xml(join(opts.home, 'daemon.log'));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    MARKER,
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(opts.label)}</string>`,
    '  <key>AssociatedBundleIdentifiers</key>',
    '  <array>',
    `    <string>${xml(MACOS_APP_BUNDLE_ID)}</string>`,
    '  </array>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...opts.command.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>${ENV_VARS.home}</key>`,
    `    <string>${xml(opts.home)}</string>`,
    '    <key>CAIRN_DAEMON_LOG_REDIRECTED</key>',
    '    <string>1</string>',
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(opts.workingDir)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ExitTimeOut</key>',
    `  <integer>${STOP_WAIT_MS / 1000}</integer>`,
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${log}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${log}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function launchctl(host: ServiceHost, args: readonly string[], timeoutMs?: number): CommandResult {
  return host.run('/bin/launchctl', args, host.env, timeoutMs);
}

const detail = (result: CommandResult) =>
  result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? 'unknown'}`;

function isOwn(path: string): boolean {
  return !lstatSync(path).isSymbolicLink() && readFileSync(path, 'utf8').split('\n')[1] === MARKER;
}

function loaded(host: ServiceHost, target: string): { pid: number; lastExit: number } | null {
  const printed = launchctl(host, ['print', target]);
  if (printed.status !== 0) return null;
  const pid = Number.parseInt(/^\s*pid = (\d+)/m.exec(printed.stdout)?.[1] ?? '0', 10);
  const lastExit = Number.parseInt(
    /^\s*last exit code = (-?\d+)/m.exec(printed.stdout)?.[1] ?? '0',
    10,
  );
  return { pid, lastExit };
}

const loadedPid = (host: ServiceHost, target: string) => loaded(host, target)?.pid ?? null;

function waitUntilUnloaded(host: ServiceHost, target: string): boolean {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + STOP_WAIT_MS;
  while (loadedPid(host, target) !== null) {
    if (Date.now() > deadline) return false;
    Atomics.wait(pause, 0, 0, 200);
  }
  return true;
}

function guiDomain(host: ServiceHost): { domain: string } | { failure: string } {
  const domain = `gui/${host.uid}`;
  const probe = launchctl(host, ['print', domain]);
  return probe.status === 0 ? { domain } : { failure: detail(probe) };
}

function install(host: ServiceHost, opts: InstallOptions): ServiceInstall {
  const gui = guiDomain(host);
  if ('failure' in gui) return { kind: 'unavailable', reason: gui.failure };
  const label = runnerAgentLabel(opts.home, host.userHome);
  const path = plistPath(host, label);
  const target = `${gui.domain}/${label}`;
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const existing = entry !== undefined && existsSync(path) ? readFileSync(path, 'utf8') : null;
  const own = entry === undefined || isOwn(path);
  let changed = false;
  if (own && (opts.rewrite !== false || existing === null)) {
    const content = renderRunnerPlist({ ...opts, label });
    if (existing !== content) {
      writeServiceFile(path, content);
      changed = true;
    }
  }
  const wasLoaded = loadedPid(host, target) !== null;
  const steps: string[][] = [['enable', target]];
  if (opts.activation === 'restart' && wasLoaded && own) {
    steps.push(['bootout', target], ['bootstrap', gui.domain, path]);
  } else if (opts.activation === 'restart' && wasLoaded) {
    steps.push(['kickstart', '-k', target]);
  } else if (opts.activation !== 'next-boot' && !wasLoaded) {
    steps.push(['bootstrap', gui.domain, path]);
  }
  for (const step of steps) {
    if (step[0] === 'bootstrap' && !waitUntilUnloaded(host, target)) {
      return { kind: 'failed', unit: label, detail: 'the previous Runner did not stop in time' };
    }
    const result = launchctl(host, step, STOP_WAIT_MS);
    if (result.status !== 0 && step[0] !== 'bootout') {
      return { kind: 'failed', unit: label, detail: detail(result) };
    }
  }
  const state =
    opts.activation === 'next-boot'
      ? 'next-boot'
      : opts.activation === 'restart' || !wasLoaded
        ? 'started'
        : (changed && existing !== null) || opts.envChanged === true
          ? 'options-changed'
          : 'already-running';
  return {
    kind: 'installed',
    unit: label,
    own,
    pid: loadedPid(host, target) ?? 0,
    state,
    linger: 'login',
  };
}

function remove(host: ServiceHost, home: string): ServiceRemoval {
  const label = runnerAgentLabel(home, host.userHome);
  const path = plistPath(host, label);
  if (!existsSync(path)) return { kind: 'none' };
  const own = isOwn(path);
  const gui = guiDomain(host);
  if ('failure' in gui) {
    if (own) rmSync(path, { force: true });
    return { kind: 'unavailable', unit: label, removedFile: own };
  }
  const target = `${gui.domain}/${label}`;
  const wasActive = (loadedPid(host, target) ?? 0) > 0;
  launchctl(host, ['bootout', target], STOP_WAIT_MS);
  waitUntilUnloaded(host, target);
  if (own) rmSync(path, { force: true });
  else launchctl(host, ['disable', target]);
  return { kind: 'removed', unit: label, own, wasActive };
}

function status(host: ServiceHost, home: string): ServiceStatus {
  const label = runnerAgentLabel(home, host.userHome);
  if (!existsSync(plistPath(host, label))) return { kind: 'none' };
  const gui = guiDomain(host);
  if ('failure' in gui) return { kind: 'unavailable', unit: label };
  const job = loaded(host, `${gui.domain}/${label}`);
  return {
    kind: 'installed',
    unit: label,
    enabled: job === null ? 'not loaded' : 'enabled',
    active:
      job === null
        ? 'inactive'
        : job.pid > 0
          ? 'active'
          : job.lastExit !== 0
            ? 'failed'
            : 'waiting to restart',
  };
}

export const launchdManager: ServiceManager = {
  noun: 'launchd agent',
  returns: 'starts at login',
  logsHint: (label) =>
    `\`${BRAND.runnerCommandName} logs\` and \`launchctl print gui/$(id -u)/${label}\``,
  install,
  remove,
  status,
  pid: (host, home) => {
    const gui = guiDomain(host);
    if ('failure' in gui) return 0;
    return loadedPid(host, `${gui.domain}/${runnerAgentLabel(home, host.userHome)}`) ?? 0;
  },
};
