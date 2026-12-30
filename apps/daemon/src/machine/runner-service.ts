import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BRAND, ENV_VARS } from '@cairn/shared';
import { SHELL_ENV_RESOLVED_VAR } from '@cairn/shared/shell-env';
import { writePrivateFile } from './private-fs.js';

export const MANAGED_UNIT_MARKER = '# Managed by cairn start; cairn stop removes it.';
export const SERVICE_ENV_FILE = 'runner-service-env.json';
const LOG_REDIRECTED_ENV = 'CAIRN_DAEMON_LOG_REDIRECTED';

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ServiceHost {
  run: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => CommandResult;
  env: NodeJS.ProcessEnv;
  userHome: string;
  user: string;
  uid: number;
  platform: NodeJS.Platform;
  runtimeDir: string | null;
}

const STOP_WAIT_MS = 150_000;

export function realServiceHost(): ServiceHost {
  const uid = process.getuid?.() ?? -1;
  return {
    run: (command, args, env, timeoutMs = 15_000) => {
      const result = spawnSync(command, args, { env, encoding: 'utf8', timeout: timeoutMs });
      return {
        status: result.error !== undefined ? null : result.status,
        stdout: result.stdout ?? '',
        stderr: result.error?.message ?? result.stderr ?? '',
      };
    },
    env: process.env,
    userHome: homedir(),
    user: process.env.USER || process.env.LOGNAME || String(uid),
    uid,
    platform: process.platform,
    runtimeDir: existsSync(`/run/user/${uid}`) ? `/run/user/${uid}` : null,
  };
}

export function runnerUnitName(home: string, userHome: string): string {
  const resolved = resolve(home);
  if (resolved === join(userHome, BRAND.homeDirName)) return 'cairn-daemon.service';
  return `cairn-daemon-${createHash('sha256').update(resolved).digest('hex').slice(0, 8)}.service`;
}

type Manager = { reachable: true; configHome: string } | { reachable: false; reason: string };

function unitPath(host: ServiceHost, unit: string, manager?: Manager): string {
  const configHome =
    manager?.reachable === true
      ? manager.configHome
      : host.env.XDG_CONFIG_HOME || join(host.userHome, '.config');
  return join(configHome, 'systemd', 'user', unit);
}

function isOwnUnit(path: string): boolean {
  return (
    !lstatSync(path).isSymbolicLink() && readFileSync(path, 'utf8').startsWith(MANAGED_UNIT_MARKER)
  );
}

function literal(value: string): string {
  if (/[\n\r\0]/.test(value))
    throw new Error(`cannot put a line break in a service file: ${value}`);
  return value.replaceAll('%', '%%');
}

function quote(value: string, expandsVariables = true): string {
  const escaped = literal(value);
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(escaped)) return escaped;
  const inner = escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `"${expandsVariables ? inner.replaceAll('$', '$$$$') : inner}"`;
}

export function renderRunnerUnit(opts: {
  home: string;
  command: readonly string[];
  workingDir: string;
}): string {
  const log = literal(join(opts.home, 'daemon.log'));
  return [
    MANAGED_UNIT_MARKER,
    '[Unit]',
    `Description=${literal(`Cairn Runner (${opts.home})`)}`,
    '',
    '[Service]',
    `Environment=${quote(`${ENV_VARS.home}=${opts.home}`, false)}`,
    `Environment=${LOG_REDIRECTED_ENV}=1`,
    `WorkingDirectory=${literal(opts.workingDir)}`,
    `ExecStart=${opts.command.map((arg) => quote(arg)).join(' ')}`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    'Restart=on-failure',
    'RestartSec=5',
    'KillMode=mixed',
    'TimeoutStopSec=600',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function systemctlEnv(host: ServiceHost): NodeJS.ProcessEnv {
  if (host.env.XDG_RUNTIME_DIR || host.runtimeDir === null) return host.env;
  return { ...host.env, XDG_RUNTIME_DIR: host.runtimeDir };
}

function systemctl(host: ServiceHost, args: readonly string[], timeoutMs?: number): CommandResult {
  return host.run('systemctl', ['--user', ...args], systemctlEnv(host), timeoutMs);
}

function detail(result: CommandResult): string {
  return result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? 'unknown'}`;
}

function userManager(host: ServiceHost): Manager {
  const probe = systemctl(host, ['show-environment']);
  if (probe.status !== 0) return { reachable: false, reason: detail(probe) };
  const configured = /^XDG_CONFIG_HOME=(.+)$/m.exec(probe.stdout)?.[1];
  return { reachable: true, configHome: configured || join(host.userHome, '.config') };
}

function mainPid(host: ServiceHost, unit: string): number {
  const shown = systemctl(host, ['show', '--property=MainPID', '--value', unit]);
  const pid = Number.parseInt(shown.stdout.trim(), 10);
  return Number.isInteger(pid) ? pid : 0;
}

function isActive(host: ServiceHost, unit: string): boolean {
  return systemctl(host, ['is-active', '--quiet', unit]).status === 0;
}

export function runnerServicePid(host: ServiceHost, home: string): number {
  const unit = runnerUnitName(home, host.userHome);
  const manager = userManager(host);
  if (!manager.reachable || !existsSync(unitPath(host, unit, manager))) return 0;
  return isActive(host, unit) ? mainPid(host, unit) : 0;
}

export type Linger = 'on' | 'enabled' | 'refused' | 'login';

function ensureLinger(host: ServiceHost): Linger {
  const shown = host.run(
    'loginctl',
    ['show-user', host.user, '--property=Linger', '--value'],
    host.env,
  );
  if (shown.status === 0 && shown.stdout.trim() === 'yes') return 'on';
  return host.run('loginctl', ['enable-linger', host.user], host.env).status === 0
    ? 'enabled'
    : 'refused';
}

export type Activation = 'now' | 'next-boot' | 'restart';

export type ServiceInstall =
  | { kind: 'unavailable'; reason: string }
  | { kind: 'failed'; unit: string; detail: string }
  | {
      kind: 'installed';
      unit: string;
      own: boolean;
      pid: number;
      state: 'started' | 'already-running' | 'options-changed' | 'next-boot';
      linger: Linger;
    };

export interface InstallOptions {
  home: string;
  command: readonly string[];
  workingDir: string;
  activation: Activation;
  envChanged?: boolean;
  rewrite?: boolean;
}

export interface ServiceManager {
  noun: string;
  returns: string;
  logsHint: (unit: string) => string;
  install: (host: ServiceHost, opts: InstallOptions) => ServiceInstall;
  remove: (host: ServiceHost, home: string) => ServiceRemoval;
  status: (host: ServiceHost, home: string) => ServiceStatus;
  pid: (host: ServiceHost, home: string) => number;
}

export function installRunnerService(host: ServiceHost, opts: InstallOptions): ServiceInstall {
  const manager = userManager(host);
  if (!manager.reachable) return { kind: 'unavailable', reason: manager.reason };
  const unit = runnerUnitName(opts.home, host.userHome);
  const path = unitPath(host, unit, manager);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const existing = entry !== undefined && existsSync(path) ? readFileSync(path, 'utf8') : null;
  const own = entry === undefined || isOwnUnit(path);
  const wasActive = isActive(host, unit);
  let changed = false;
  if (own && (opts.rewrite !== false || existing === null)) {
    const content = renderRunnerUnit(opts);
    if (existing !== content) {
      writeServiceFile(path, content);
      changed = true;
      systemctl(host, ['daemon-reload']);
    }
  }
  const steps =
    opts.activation === 'now'
      ? [['enable', '--now', unit]]
      : opts.activation === 'restart'
        ? [
            ['enable', unit],
            ['restart', unit],
          ]
        : [['enable', unit]];
  for (const step of steps) {
    const result = systemctl(host, step, STOP_WAIT_MS);
    if (result.status !== 0) return { kind: 'failed', unit, detail: detail(result) };
  }
  const state =
    opts.activation === 'next-boot'
      ? 'next-boot'
      : opts.activation === 'restart' || !wasActive
        ? 'started'
        : (changed && existing !== null) || opts.envChanged === true
          ? 'options-changed'
          : 'already-running';
  return {
    kind: 'installed',
    unit,
    own,
    pid: mainPid(host, unit),
    state,
    linger: ensureLinger(host),
  };
}

export type ServiceRemoval =
  | { kind: 'unavailable'; unit: string; removedFile: boolean }
  | { kind: 'none' }
  | { kind: 'removed'; unit: string; own: boolean; wasActive: boolean };

export function removeRunnerService(host: ServiceHost, home: string): ServiceRemoval {
  const unit = runnerUnitName(home, host.userHome);
  const manager = userManager(host);
  const path = unitPath(host, unit, manager);
  if (!existsSync(path)) return { kind: 'none' };
  const own = isOwnUnit(path);
  if (!manager.reachable) {
    if (own) {
      rmSync(path, { force: true });
      rmSync(join(dirname(path), 'default.target.wants', unit), { force: true });
    }
    return { kind: 'unavailable', unit, removedFile: own };
  }
  const wasActive = isActive(host, unit);
  systemctl(host, ['disable', '--now', unit], STOP_WAIT_MS);
  if (own) {
    rmSync(path, { force: true });
    systemctl(host, ['daemon-reload']);
  }
  return { kind: 'removed', unit, own, wasActive };
}

export type ServiceStatus =
  | { kind: 'none' }
  | { kind: 'unavailable'; unit: string }
  | { kind: 'installed'; unit: string; enabled: string; active: string };

export function runnerServiceStatus(host: ServiceHost, home: string): ServiceStatus {
  const unit = runnerUnitName(home, host.userHome);
  const manager = userManager(host);
  if (!existsSync(unitPath(host, unit, manager))) return { kind: 'none' };
  if (!manager.reachable) return { kind: 'unavailable', unit };
  return {
    kind: 'installed',
    unit,
    enabled: systemctl(host, ['is-enabled', unit]).stdout.trim() || 'unknown',
    active: systemctl(host, ['is-active', unit]).stdout.trim() || 'unknown',
  };
}

const INTERNAL_ENV: readonly string[] = [
  ENV_VARS.home,
  ENV_VARS.parentPid,
  LOG_REDIRECTED_ENV,
  SHELL_ENV_RESOLVED_VAR,
  'CAIRN_SELF_UPDATE_CHILD',
  'CAIRN_SELF_UPDATE_ATTEMPT',
  'CAIRN_SELF_UPDATE_TARGET',
];
const SECRET_ENV = /TOKEN|PASSWORD|SECRET|KEY/;
const PASSED_ENV =
  /^(?:PATH|LANG|LC_[A-Z_]+|CAIRN_[A-Z0-9_]+|(?:HTTPS?|ALL|NO)_PROXY|(?:https?|all|no)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR))$/;

function serviceEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (
      typeof value === 'string' &&
      PASSED_ENV.test(name) &&
      !INTERNAL_ENV.includes(name) &&
      !SECRET_ENV.test(name)
    ) {
      kept[name] = value;
    }
  }
  return kept;
}

const serviceEnvPath = (home: string) => join(home, SERVICE_ENV_FILE);

function writeEnvFile(home: string, values: Record<string, string>): void {
  writePrivateFile(serviceEnvPath(home), `${JSON.stringify(values, null, 2)}\n`);
}

export function writeServiceEnv(home: string, env: NodeJS.ProcessEnv, apiKey?: string): boolean {
  const path = serviceEnvPath(home);
  let before: unknown = null;
  try {
    before = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  } catch {
    before = null;
  }
  const previousKey =
    before !== null && typeof before === 'object'
      ? (before as Record<string, unknown>)[ENV_VARS.apiKey]
      : undefined;
  const kept = serviceEnv(env);
  const key = apiKey ?? (typeof previousKey === 'string' ? previousKey : undefined);
  if (key !== undefined) kept[ENV_VARS.apiKey] = key;
  writeEnvFile(home, kept);
  return apiKey !== undefined && apiKey !== previousKey;
}

export function removeServiceEnv(home: string): void {
  rmSync(serviceEnvPath(home), { force: true });
}

export function applyServiceEnv(home: string, env: NodeJS.ProcessEnv): void {
  const path = serviceEnvPath(home);
  if (!existsSync(path)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== 'object') return;
  const values = parsed as Record<string, unknown>;
  const apiKey = values[ENV_VARS.apiKey];
  Object.assign(env, serviceEnv(values as NodeJS.ProcessEnv));
  if (typeof apiKey !== 'string') return;
  if (existsSync(join(home, 'machine.json'))) {
    const { [ENV_VARS.apiKey]: _used, ...rest } = values;
    writeEnvFile(home, serviceEnv(rest as NodeJS.ProcessEnv));
    return;
  }
  env[ENV_VARS.apiKey] = apiKey;
}

export function writeServiceFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode: 0o644, flag: 'wx' });
  chmodSync(temp, 0o644);
  renameSync(temp, path);
}

export const systemdManager: ServiceManager = {
  noun: 'systemd user service',
  returns: 'starts after a reboot',
  logsHint: (unit) => `\`${BRAND.runnerCommandName} logs\` and \`journalctl --user -u ${unit}\``,
  install: installRunnerService,
  remove: removeRunnerService,
  status: runnerServiceStatus,
  pid: runnerServicePid,
};
