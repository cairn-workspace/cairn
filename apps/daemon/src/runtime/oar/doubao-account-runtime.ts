import { type ChildProcess, spawn } from 'node:child_process';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import type {
  AuthStatus,
  AuthStatusOptions,
  AvailableInstallation,
  InstallationSnapshot,
  LoginOptions,
  LoginResult,
  LogoutOptions,
  LogoutResult,
  ProviderLoginInteraction,
} from '@botiverse/oar';
import { resolveAcpSpawnCommand, terminateChildProcessTree } from '@cairn/oar-runtime/acp';
import {
  ACCOUNT_LOGIN_QR_PNG_BASE64_MAX,
  ACP_AUTO_DETECT_PRESETS,
  DOUBAO_ACP_AGENT_ID,
} from '@cairn/shared';

export interface ScanLoginInteraction extends ProviderLoginInteraction {
  onScan?(qrPngBase64: string): void;
}

const NO_UPDATE_CHECK_ENV = 'DOUBAO_CLI_NO_UPDATE_CHECK';
const AUTH_STATUS_TIMEOUT_MS = 20_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const OUTPUT_CAP_BYTES = 64 * 1024;
const KILL_GRACE_MS = 3_000;
const QR_IMAGE_LINE = /^QR_IMAGE=(.+)$/;
const LOGIN_REQUIRED_EXIT_CODE = 4;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const QR_PNG_MAX_BYTES = Math.floor((ACCOUNT_LOGIN_QR_PNG_BASE64_MAX / 4) * 3);
const ERROR_CODE_LINE = /^([a-z][a-z0-9_]{2,40}):/;
const USER_ID_LINE = /^用户 ID[：:]\s*(\d{1,32})$/;

function doubaoCommand(): string {
  const preset = ACP_AUTO_DETECT_PRESETS.find((entry) => entry.id === DOUBAO_ACP_AGENT_ID);
  return preset?.command ?? DOUBAO_ACP_AGENT_ID;
}

function cliEnv(overlay: Readonly<Record<string, string | null>> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  env[NO_UPDATE_CHECK_ENV] = '1';
  return env;
}

interface CliRun {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly onStdoutLine: (listener: (line: string) => void) => void;
}

function startCli(
  installation: AvailableInstallation,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): CliRun | null {
  if (installation.via !== 'executable') return null;
  const resolved = resolveAcpSpawnCommand(installation.command, args, { env });
  if (resolved === null) return null;
  const child = spawn(resolved.command, [...resolved.args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: resolved.shell,
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let out = '';
  let err = '';
  let pending = '';
  const listeners: Array<(line: string) => void> = [];
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    if (out.length < OUTPUT_CAP_BYTES) out += chunk;
    pending += chunk;
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      for (const listener of listeners) listener(line);
      newline = pending.indexOf('\n');
    }
  });
  child.stderr?.on('data', (chunk: string) => {
    if (err.length < OUTPUT_CAP_BYTES) err += chunk;
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', (code) => resolve(code));
  });
  return {
    child,
    exited,
    stdout: () => out,
    stderr: () => err,
    onStdoutLine: (listener) => {
      listeners.push(listener);
    },
  };
}

function stopCli(run: CliRun): Promise<void> {
  return terminateChildProcessTree(run.child, KILL_GRACE_MS, {
    onExited: run.exited.then(() => {}),
  });
}

type CliOutcome =
  | { readonly kind: 'exited'; readonly code: number | null; readonly output: string }
  | { readonly kind: 'timed_out' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'not_started' };

async function awaitCli(
  run: CliRun,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<CliOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<'timed_out' | 'aborted'>((resolve) => {
    timer = setTimeout(() => resolve('timed_out'), timeoutMs);
    timer.unref?.();
    if (signal?.aborted === true) resolve('aborted');
    onAbort = () => resolve('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const first = await Promise.race([run.exited.then((code) => ({ code })), interrupted]);
    if (typeof first === 'string') {
      await stopCli(run);
      return { kind: first };
    }
    return { kind: 'exited', code: first.code, output: `${run.stdout()}\n${run.stderr()}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}

function errorCodeOf(output: string): string | undefined {
  for (const raw of output.split('\n')) {
    const match = ERROR_CODE_LINE.exec(raw.trim());
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function userIdOf(output: string): string | undefined {
  for (const raw of output.split('\n')) {
    const match = USER_ID_LINE.exec(raw.trim());
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function failureDetail(action: string, outcome: CliOutcome): string {
  if (outcome.kind === 'timed_out') return `${action}超时`;
  if (outcome.kind === 'exited') {
    const code = errorCodeOf(outcome.output);
    return `${action}失败（${code ?? `退出码 ${outcome.code ?? '无'}`}）`;
  }
  return `${action}失败`;
}

function readQrPng(filePath: string): string | null {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size < PNG_MAGIC.length || stat.size > QR_PNG_MAX_BYTES) return null;
    const bytes = readFileSync(filePath);
    if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return null;
    return bytes.toString('base64');
  } catch {
    return null;
  } finally {
    try {
      unlinkSync(filePath);
    } catch {}
  }
}

async function installation(): Promise<InstallationSnapshot> {
  const resolved = resolveAcpSpawnCommand(doubaoCommand(), [], { env: process.env });
  if (resolved === null) return { kind: 'not_found' };
  return { kind: 'available', via: 'executable', command: resolved.resolvedPath };
}

async function authStatus(
  inst: AvailableInstallation,
  options?: AuthStatusOptions,
): Promise<AuthStatus> {
  const run = startCli(inst, ['auth', 'status', '--verify'], cliEnv(options?.env));
  if (run === null) return { kind: 'unknown', detail: '豆包命令无法启动' };
  const outcome = await awaitCli(run, options?.timeoutMs ?? AUTH_STATUS_TIMEOUT_MS, undefined);
  if (outcome.kind === 'exited' && outcome.code === 0) {
    const userId = userIdOf(outcome.output);
    return {
      kind: 'logged_in',
      source: 'doubao-cli',
      ...(userId === undefined ? {} : { account: { accountId: userId } }),
    };
  }
  if (
    outcome.kind === 'exited' &&
    (outcome.code === LOGIN_REQUIRED_EXIT_CODE || errorCodeOf(outcome.output) === 'login_required')
  ) {
    return { kind: 'logged_out', source: 'doubao-cli' };
  }
  return {
    kind: 'unknown',
    source: 'doubao-cli',
    detail: failureDetail('豆包登录状态查询', outcome),
  };
}

async function login(
  inst: AvailableInstallation,
  interaction: ScanLoginInteraction,
  options?: LoginOptions,
): Promise<LoginResult> {
  if (interaction.signal?.aborted === true) return { kind: 'cancelled' };
  const run = startCli(inst, ['login', '--qr=png'], cliEnv(options?.env));
  if (run === null) {
    return { kind: 'failed', reason: 'process_failed', detail: '豆包命令无法启动' };
  }
  run.onStdoutLine((line) => {
    const match = QR_IMAGE_LINE.exec(line.trim());
    if (match?.[1] === undefined) return;
    const png = readQrPng(match[1].trim());
    if (png !== null) interaction.onScan?.(png);
  });
  const outcome = await awaitCli(run, options?.timeoutMs ?? LOGIN_TIMEOUT_MS, interaction.signal);
  if (outcome.kind === 'aborted') return { kind: 'cancelled' };
  if (outcome.kind === 'exited' && outcome.code === 0) return { kind: 'logged_in' };
  return {
    kind: 'failed',
    reason: outcome.kind === 'timed_out' ? 'timed_out' : 'process_failed',
    detail: failureDetail('豆包扫码登录', outcome),
  };
}

async function logout(inst: AvailableInstallation, options?: LogoutOptions): Promise<LogoutResult> {
  const run = startCli(inst, ['logout'], cliEnv(options?.env));
  if (run === null) {
    return { kind: 'failed', reason: 'process_failed', detail: '豆包命令无法启动' };
  }
  const outcome = await awaitCli(run, options?.timeoutMs ?? LOGOUT_TIMEOUT_MS, undefined);
  if (outcome.kind === 'exited' && outcome.code === 0) return { kind: 'logged_out' };
  return {
    kind: 'failed',
    reason: outcome.kind === 'timed_out' ? 'timed_out' : 'process_failed',
    detail: failureDetail('豆包退出登录', outcome),
  };
}

export const doubaoAccountRuntime = { installation, authStatus, login, logout };
