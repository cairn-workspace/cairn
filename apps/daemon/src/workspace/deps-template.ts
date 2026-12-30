import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_MARKERS } from '@cairn/shared';

export type DepHydrationStrategy =
  'apfs-clone' | 'linux-reflink' | 'windows-refs-clone' | 'pnpm-hardlink' | 'skipped';

export interface DepExecResult {
  readonly ok: boolean;
  readonly code: number | null;
  readonly stderr: string;
}

export type DepExecCommand = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<DepExecResult>;

export interface HydrateWorktreeDepsInput {
  readonly workspacesRoot: string;
  readonly projectId: string;
  readonly worktreeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly devDriveRefs?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly execCommand?: DepExecCommand;
}

export interface HydrateWorktreeDepsResult {
  readonly hydrated: boolean;
  readonly strategy: DepHydrationStrategy;
}

const DEPS_TEMPLATE_DIR = WORKSPACE_MARKERS.depsTemplateDir;
const DEPS_HASH_FILE = WORKSPACE_MARKERS.depsHashFile;
const LOCKFILE_CANDIDATES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
] as const;
const DEFAULT_DEP_TIMEOUT_MS = 120_000;

export function selectDepHydrationStrategy(
  platform: NodeJS.Platform = process.platform,
  capabilities: { readonly devDriveRefs?: boolean } = {},
): DepHydrationStrategy {
  if (platform === 'darwin') return 'apfs-clone';
  if (platform === 'linux') return 'linux-reflink';
  if (platform === 'win32') {
    return capabilities.devDriveRefs === true ? 'windows-refs-clone' : 'pnpm-hardlink';
  }
  return 'pnpm-hardlink';
}

export function projectDepsTemplateDir(workspacesRoot: string, projectId: string): string {
  return join(workspacesRoot, projectId, DEPS_TEMPLATE_DIR);
}

export function computeLockfileHash(worktreeDir: string): string | null {
  for (const name of LOCKFILE_CANDIDATES) {
    const candidate = join(worktreeDir, name);
    if (!existsSync(candidate)) continue;
    try {
      return `${name}:${createHash('sha256').update(readFileSync(candidate)).digest('hex')}`;
    } catch {
      return null;
    }
  }
  return null;
}

function createDepsAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const message =
    reason instanceof Error && reason.message !== ''
      ? `worktree dependency hydration aborted: ${reason.message}`
      : typeof reason === 'string' && reason !== ''
        ? `worktree dependency hydration aborted: ${reason}`
        : 'worktree dependency hydration aborted';
  return Object.assign(new Error(message, reason !== undefined ? { cause: reason } : undefined), {
    name: 'AbortError',
  });
}

function defaultExecCommand(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<DepExecResult> {
  if (opts.signal?.aborted) {
    return Promise.reject(createDepsAbortError(opts.signal));
  }
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      detached,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let aborted = false;
    const killTree = () => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        }).on('error', () => {
          try {
            child.kill('SIGKILL');
          } catch {}
        });
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      killTree();
    };
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      try {
        killTree();
      } catch (err) {
        console.warn('[workspace-deps-template] failed to kill timed-out deps process', {
          cmd,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }, opts.timeoutMs);
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      cleanup();
      if (aborted) {
        reject(createDepsAbortError(opts.signal));
        return;
      }
      resolve({ ok: false, code: null, stderr: err.message });
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted) {
        reject(createDepsAbortError(opts.signal));
        return;
      }
      const ok = cmd === 'robocopy' ? code !== null && code < 8 : code === 0;
      resolve({ ok, code, stderr: stderr.trim() });
    });
  });
}

function cowCopyArgs(
  strategy: Exclude<DepHydrationStrategy, 'pnpm-hardlink' | 'skipped'>,
  src: string,
  dest: string,
): { cmd: string; args: string[] } {
  if (strategy === 'apfs-clone') {
    return { cmd: 'cp', args: ['-cR', src, dest] };
  }
  if (strategy === 'linux-reflink') {
    return { cmd: 'cp', args: ['-a', '--reflink=always', src, dest] };
  }
  return {
    cmd: 'robocopy',
    args: [src, dest, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1'],
  };
}

export async function hydrateWorktreeDeps(
  input: HydrateWorktreeDepsInput,
): Promise<HydrateWorktreeDepsResult> {
  if (input.signal?.aborted) throw createDepsAbortError(input.signal);
  const targetNodeModules = join(input.worktreeDir, 'node_modules');
  if (existsSync(targetNodeModules)) {
    return { hydrated: false, strategy: 'skipped' };
  }
  const templateDir = projectDepsTemplateDir(input.workspacesRoot, input.projectId);
  const templateNodeModules = join(templateDir, 'node_modules');
  const templateHashFile = join(templateDir, DEPS_HASH_FILE);
  const worktreeHash = computeLockfileHash(input.worktreeDir);
  const templateHashMatches =
    !existsSync(templateHashFile) ||
    worktreeHash === null ||
    readFileSync(templateHashFile, 'utf8').trim() === worktreeHash;

  const exec = input.execCommand ?? defaultExecCommand;
  const timeoutMs = input.timeoutMs ?? DEFAULT_DEP_TIMEOUT_MS;
  const platform = input.platform ?? process.platform;
  const strategy = selectDepHydrationStrategy(platform, { devDriveRefs: input.devDriveRefs });
  const signalOpt = input.signal !== undefined ? { signal: input.signal } : {};

  if (
    existsSync(templateNodeModules) &&
    templateHashMatches &&
    strategy !== 'pnpm-hardlink' &&
    strategy !== 'skipped'
  ) {
    const invocation = cowCopyArgs(strategy, templateNodeModules, targetNodeModules);
    let res: DepExecResult;
    try {
      res = await exec(invocation.cmd, invocation.args, {
        cwd: input.worktreeDir,
        timeoutMs,
        ...signalOpt,
      });
    } catch (error) {
      if (existsSync(targetNodeModules)) {
        rmSync(targetNodeModules, { recursive: true, force: true });
      }
      throw error;
    }
    if (input.signal?.aborted) {
      if (existsSync(targetNodeModules)) {
        rmSync(targetNodeModules, { recursive: true, force: true });
      }
      throw createDepsAbortError(input.signal);
    }
    if (res.ok) {
      return { hydrated: true, strategy };
    }
    if (existsSync(targetNodeModules)) {
      rmSync(targetNodeModules, { recursive: true, force: true });
    }
  }

  if (input.signal?.aborted) throw createDepsAbortError(input.signal);
  if (
    existsSync(join(input.worktreeDir, 'pnpm-lock.yaml')) &&
    existsSync(join(input.worktreeDir, 'package.json'))
  ) {
    let fallback: DepExecResult;
    try {
      fallback = await exec('pnpm', ['install', '--offline', '--prefer-offline'], {
        cwd: input.worktreeDir,
        timeoutMs,
        ...signalOpt,
      });
    } catch (error) {
      if (existsSync(targetNodeModules)) {
        rmSync(targetNodeModules, { recursive: true, force: true });
      }
      throw error;
    }
    if (input.signal?.aborted) {
      if (existsSync(targetNodeModules)) {
        rmSync(targetNodeModules, { recursive: true, force: true });
      }
      throw createDepsAbortError(input.signal);
    }
    if (fallback.ok) {
      return { hydrated: true, strategy: 'pnpm-hardlink' };
    }
  }

  return { hydrated: false, strategy: 'skipped' };
}

export async function syncProjectDepsTemplate(input: {
  readonly workspacesRoot: string;
  readonly projectId: string;
  readonly worktreeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly devDriveRefs?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly execCommand?: DepExecCommand;
}): Promise<boolean> {
  if (input.signal?.aborted) throw createDepsAbortError(input.signal);
  const sourceNodeModules = join(input.worktreeDir, 'node_modules');
  if (!existsSync(sourceNodeModules)) return false;
  const worktreeHash = computeLockfileHash(input.worktreeDir);
  if (worktreeHash === null) return false;

  const templateDir = projectDepsTemplateDir(input.workspacesRoot, input.projectId);
  const templateHashFile = join(templateDir, DEPS_HASH_FILE);
  const templateNodeModules = join(templateDir, 'node_modules');
  if (
    existsSync(templateNodeModules) &&
    existsSync(templateHashFile) &&
    readFileSync(templateHashFile, 'utf8').trim() === worktreeHash
  ) {
    return false;
  }

  const platform = input.platform ?? process.platform;
  const strategy = selectDepHydrationStrategy(platform, { devDriveRefs: input.devDriveRefs });
  if (strategy === 'pnpm-hardlink' || strategy === 'skipped') return false;

  mkdirSync(templateDir, { recursive: true });
  const stagingDir = join(templateDir, `.node_modules.tmp-${process.pid}-${Date.now()}`);
  const exec = input.execCommand ?? defaultExecCommand;
  const invocation = cowCopyArgs(strategy, sourceNodeModules, stagingDir);
  let res: DepExecResult;
  try {
    res = await exec(invocation.cmd, invocation.args, {
      cwd: templateDir,
      timeoutMs: input.timeoutMs ?? DEFAULT_DEP_TIMEOUT_MS,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
  if (input.signal?.aborted || !res.ok) {
    rmSync(stagingDir, { recursive: true, force: true });
    if (input.signal?.aborted) throw createDepsAbortError(input.signal);
    return false;
  }
  rmSync(templateNodeModules, { recursive: true, force: true });
  const { renameSync } = await import('node:fs');
  renameSync(stagingDir, templateNodeModules);
  writeFileSync(templateHashFile, `${worktreeHash}\n`);
  return true;
}
