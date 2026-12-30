import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import {
  type BoundGitCredentials,
  isMissingCommandHookNote,
  missingSetupCommand,
  type StepFailureCode,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { childEnv } from '../machine/child-env.js';
import { ProcessTree } from '../machine/process-tree.js';
import { gitCredentialEnv } from './git/index.js';

export const HOOK_OUTPUT_CHAR_LIMIT = 100_000;
const HOOK_TREE_ENV = 'CAIRN_HOOK_TREE';
const EXIT_STDIO_GRACE_MS = 100;

export interface WorkspaceHookNote {
  name: 'setup' | 'resume';
  status: 'ok' | 'failed' | 'timeout';
  exitCode: number | null;
  output: string;
  totalChars: number;
  ms: number;
}

export class WorkspaceHookError extends Error {
  readonly note: WorkspaceHookNote;
  readonly failureCode: StepFailureCode | undefined;
  readonly missingCommand: string | undefined;

  constructor(note: WorkspaceHookNote, message: string) {
    super(message);
    this.name = 'WorkspaceHookError';
    this.note = note;
    if (note.status === 'failed') {
      const missing = missingSetupCommand(note.output);
      if (missing !== null) this.missingCommand = missing;
      this.failureCode = isMissingCommandHookNote(note) ? 'missing_tool' : 'setup_hook';
    }
  }
}

export interface RunWorkspaceHookInput {
  cwd: string;
  name: 'setup' | 'resume';
  credentials: BoundGitCredentials | null;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  log: (line: string) => void;
}

function createHookAbortError(name: 'setup' | 'resume', signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const suffix =
    reason instanceof Error && reason.message !== ''
      ? `: ${reason.message}`
      : typeof reason === 'string' && reason !== ''
        ? `: ${reason}`
        : '';
  return Object.assign(
    new Error(
      `workspace hook .agents/${name} aborted${suffix}`,
      reason !== undefined ? { cause: reason } : undefined,
    ),
    { name: 'AbortError' },
  );
}

export function isHookExecutable(
  mode: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') return true;
  return (mode & 0o111) !== 0;
}

export interface HookCommand {
  command: string;
  args: string[];
}

export interface ResolveHookCommandOptions {
  platform?: NodeJS.Platform;
  firstLine?: string;
  shPath?: string | null;
  execPath?: string;
  comSpec?: string;
  env?: NodeJS.ProcessEnv;
}

function readFirstLine(filePath: string): string {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(512);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    const head = buffer.toString('utf8', 0, bytesRead);
    const lineBreak = head.indexOf('\n');
    const raw = lineBreak === -1 ? head : head.slice(0, lineBreak);
    return raw.replace(/\r$/, '');
  } finally {
    closeSync(fd);
  }
}

function findExecutableOnPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean = existsSync,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const rawDir of pathValue.split(';')) {
    const dir = rawDir.trim();
    if (dir === '') continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function findWindowsPosixShell(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string | null {
  const searchGitInstalls = (bases: readonly (string | undefined)[]): string | null => {
    for (const base of bases) {
      if (base === undefined || base === '') continue;
      for (const rel of [
        ['Git', 'bin', 'sh.exe'],
        ['Git', 'usr', 'bin', 'sh.exe'],
        ['Git', 'bin', 'bash.exe'],
      ]) {
        const candidate = join(base, ...rel);
        if (exists(candidate)) return candidate;
      }
    }
    return null;
  };
  const fromEnvBases = searchGitInstalls([
    env.ProgramW6432,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.LocalAppData !== undefined ? join(env.LocalAppData, 'Programs') : undefined,
  ]);
  if (fromEnvBases !== null) return fromEnvBases;
  const gitExe = findExecutableOnPath(['git.exe', 'git.cmd'], env, exists);
  if (gitExe !== null) {
    const gitRoot = dirname(dirname(gitExe));
    for (const rel of [
      ['bin', 'sh.exe'],
      ['usr', 'bin', 'sh.exe'],
      ['bin', 'bash.exe'],
    ]) {
      const candidate = join(gitRoot, ...rel);
      if (exists(candidate)) return candidate;
    }
  }
  const fromDefaultBases = searchGitInstalls(['C:\\Program Files', 'C:\\Program Files (x86)']);
  if (fromDefaultBases !== null) return fromDefaultBases;
  return findExecutableOnPath(['sh.exe'], env, exists);
}

function isPosixShellName(raw: string): boolean {
  const base = raw.split('/').pop()?.split('\\').pop()?.toLowerCase() ?? '';
  return base === 'sh' || base === 'bash' || base === 'dash' || base === 'ash' || base === 'zsh';
}

function parseShebangInterpreter(
  firstLine: string,
): { interpreter: string; args: string[] } | null {
  if (!firstLine.startsWith('#!')) return null;
  const trimmed = firstLine.slice(2).trim();
  if (trimmed === '') return null;
  const parts = trimmed.split(/\s+/);
  const first = parts[0];
  if (first === undefined) return null;
  const base = first.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'env' && parts.length > 1) {
    const startIndex = parts[1] === '-S' ? 2 : 1;
    const target = parts[startIndex];
    if (target !== undefined) {
      return { interpreter: target, args: parts.slice(startIndex + 1) };
    }
  }
  return { interpreter: first, args: parts.slice(1) };
}

export function resolveHookCommand(
  hookPath: string,
  options: ResolveHookCommandOptions = {},
): HookCommand {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { command: hookPath, args: [] };

  const env = options.env ?? process.env;
  const comSpec = options.comSpec ?? env.ComSpec ?? 'cmd.exe';
  const execPath = options.execPath ?? nodeExecPath();
  const extension = extname(hookPath).toLowerCase();

  if (extension === '.cmd' || extension === '.bat') {
    return { command: comSpec, args: ['/d', '/c', hookPath] };
  }
  if (extension === '.exe' || extension === '.com') {
    return { command: hookPath, args: [] };
  }
  if (extension === '.ps1') {
    return { command: 'pwsh', args: ['-NoProfile', '-File', hookPath] };
  }

  const shPath = options.shPath !== undefined ? options.shPath : findWindowsPosixShell(env);
  const firstLine = options.firstLine ?? readFirstLine(hookPath);
  const shebang = parseShebangInterpreter(firstLine);

  if (shebang !== null) {
    const name = shebang.interpreter.split('/').pop()?.split('\\').pop()?.toLowerCase() ?? '';
    if (name === 'node' || name === 'node.exe') {
      return { command: execPath, args: [...shebang.args, hookPath] };
    }
    if (isPosixShellName(shebang.interpreter)) {
      if (shPath !== null) return { command: shPath, args: [hookPath] };
      return { command: comSpec, args: ['/d', '/c', hookPath] };
    }
    return { command: shebang.interpreter, args: [...shebang.args, hookPath] };
  }

  if (shPath !== null) return { command: shPath, args: [hookPath] };
  return { command: comSpec, args: ['/d', '/c', hookPath] };
}

export async function runWorkspaceHook(
  input: RunWorkspaceHookInput,
): Promise<WorkspaceHookNote | null> {
  const { cwd, name, credentials, timeoutMs, signal, log } = input;
  if (signal?.aborted) throw createHookAbortError(name, signal);
  const path = join(cwd, WORKSPACE_MARKERS.agentsDir, name);
  if (!existsSync(path)) return null;
  const st = statSync(path);
  if (!st.isFile()) {
    throw new WorkspaceHookError(
      hookNote(name, 'failed', null, '', 0, 0),
      `workspace hook .agents/${name} is not a regular file — fix or remove it`,
    );
  }
  if (!isHookExecutable(st.mode)) {
    throw new WorkspaceHookError(
      hookNote(name, 'failed', null, '', 0, 0),
      `workspace hook .agents/${name} is not executable — run chmod +x .agents/${name}`,
    );
  }
  log(`${name} hook: running`);
  const hookTreeId = randomUUID();
  const env: NodeJS.ProcessEnv = childEnv({
    ...(credentials !== null ? gitCredentialEnv(credentials) : {}),
    ...input.env,
    [HOOK_TREE_ENV]: hookTreeId,
  });
  const startedAt = Date.now();
  let kept = '';
  let total = 0;
  const collect = (buf: Buffer): void => {
    const s = buf.toString('utf8');
    total += s.length;
    if (kept.length < HOOK_OUTPUT_CHAR_LIMIT) {
      kept += s.slice(0, HOOK_OUTPUT_CHAR_LIMIT - kept.length);
    }
  };
  let timedOut = false;
  let aborted = false;
  let spawnError: Error | null = null;
  let settled = false;
  const { command, args } = resolveHookCommand(path, { env });
  const child = spawn(command, args, {
    cwd,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const destroyStdio = (): void => {
    child.stdout?.removeListener('data', collect);
    child.stderr?.removeListener('data', collect);
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const note = await new Promise<WorkspaceHookNote>((resolve) => {
    const killHookTree = (onDone: () => void): void => {
      destroyStdio();
      if (child.pid !== undefined) {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          }).on('error', () => child.kill('SIGKILL'));
          onDone();
          return;
        }
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
            console.warn('[workspace-hooks] failed to SIGKILL hook process group', {
              pid: child.pid,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const tree = new ProcessTree(child.pid, { env: HOOK_TREE_ENV, value: hookTreeId }, 100);
        void tree.kill().finally(onDone);
        return;
      }
      onDone();
    };
    const onAbort = (): void => {
      if (aborted || settled) return;
      aborted = true;
      killHookTree(() => finish(null));
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killHookTree(() => finish(null));
    }, timeoutMs);
    child.on('error', (err: Error) => {
      spawnError = err;
      finish(null);
    });
    child.on('exit', (code: number | null) => {
      if (settled || exitGraceTimer !== null) return;
      exitGraceTimer = setTimeout(() => {
        destroyStdio();
        finish(code);
      }, EXIT_STDIO_GRACE_MS);
      exitGraceTimer.unref();
    });
    child.on('close', (code: number | null) => finish(code));
    function finish(code: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (exitGraceTimer !== null) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = null;
      }
      const ms = Date.now() - startedAt;
      if (aborted) {
        log(`${name} hook: aborted (${ms}ms)`);
        resolve(hookNote(name, 'failed', null, kept, total, ms));
        return;
      }
      if (spawnError !== null) {
        log(`${name} hook: spawn failed (${spawnError.message})`);
        resolve(hookNote(name, 'failed', null, kept, total, ms));
        return;
      }
      if (timedOut && (code === null || process.platform === 'win32')) {
        resolve(hookNote(name, 'timeout', null, kept, total, ms));
        return;
      }
      resolve(hookNote(name, code === 0 ? 'ok' : 'failed', code, kept, total, ms));
    }
  });
  if (aborted || signal?.aborted) {
    throw createHookAbortError(name, signal);
  }
  if (note.status === 'ok') {
    log(`${name} hook: ok (${note.ms}ms)`);
    return note;
  }
  throw new WorkspaceHookError(note, workspaceHookErrorMessage(note));
}

function hookNote(
  name: 'setup' | 'resume',
  status: WorkspaceHookNote['status'],
  exitCode: number | null,
  output: string,
  totalChars: number,
  ms: number,
): WorkspaceHookNote {
  return { name, status, exitCode, output, totalChars, ms };
}

export function workspaceHookErrorMessage(note: WorkspaceHookNote): string {
  const tail = tailOf(note.output);
  if (note.status === 'timeout') {
    return `workspace hook .agents/${note.name} timed out after ${Math.round(note.ms / 1000)}s and its process group was killed${tail !== '' ? ` — last output: ${tail}` : ''}`;
  }
  const missing = missingSetupCommand(note.output);
  const missingPart = missing !== null ? ` (missing command: ${missing})` : '';
  return `workspace hook .agents/${note.name} exited ${note.exitCode}${missingPart}${tail !== '' ? ` — ${tail}` : ''}`;
}

function tailOf(output: string): string {
  const trimmed = output.trim();
  if (trimmed === '') return '';
  const lines = trimmed.split('\n');
  return lines.slice(-5).join('\n').slice(-500);
}
