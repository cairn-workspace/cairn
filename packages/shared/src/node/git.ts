import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, rmSync } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: @cairn/shared/git is the sole simple-git seam per OAR vNext §10.5.3
import { type SimpleGit, type SimpleGitOptions, simpleGit } from 'simple-git';
import type { CompareFile } from '../contracts/merge-gate.js';
import { RETRY_PARKED_MARK } from '../protocol/task-failure.js';
import type {
  BoundGitCredentials,
  CommitIdentity,
  GitCredentialSource,
  GitFileAtRef,
  GitOps,
  GitRefInfo,
  GitTreeEntry,
} from '../tools/git-ops.js';
import { sleep } from '../tools/sleep.js';

const META_TIMEOUT_MS = 15_000;
const TIMEOUT_KILL_GRACE_MS = 2_000;
const FAILURE_TAIL_LINES = 40;
const FULL_SHA = /^[0-9a-f]{40,64}$/;

const REPO_BINDING_ENV =
  /^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES)$/;

/**
 * Explicit environment allowlist passed to `simple-git` under `strict: true`.
 * Includes isolated `HOME` / `XDG_CONFIG_HOME` alongside git, HTTP/CGI, proxy,
 * and credential-helper variables used by Cairn server and daemon.
 */
export const DEFAULT_GIT_ALLOW_ENVIRONMENT: readonly string[] = [
  'HOME',
  'XDG_CONFIG_HOME',
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_TERMINAL_PROMPT',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_INDEX_FILE',
  'GIT_LITERAL_PATHSPECS',
  'GIT_OPTIONAL_LOCKS',
  'GIT_TRACE2_EVENT',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'NO_PROXY',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'CAIRN_GIT_CRED_PROTOCOL',
  'CAIRN_GIT_CRED_HOST',
  'CAIRN_GIT_CRED_USERNAME',
  'CAIRN_GIT_CRED_PASSWORD',
  'CAIRN_GIT_CRED_FILE',
];

export interface GitRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: Buffer;
  stderr: string;
}

export interface RunGitOptions {
  cwd?: string;
  stdin?: Uint8Array;
  env?: NodeJS.ProcessEnv;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Use detached process-group kill on timeout so grandchild processes that
   * escape and hold stdio pipes open still settle cleanly.
   */
  processGroupTimeout?: boolean;
}

function createGitAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const message =
    reason instanceof Error && reason.message !== ''
      ? `git operation aborted: ${reason.message}`
      : typeof reason === 'string' && reason !== ''
        ? `git operation aborted: ${reason}`
        : 'git operation aborted';
  return Object.assign(new Error(message, reason !== undefined ? { cause: reason } : undefined), {
    name: 'AbortError',
  });
}

function isGitAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export interface CreateSimpleGitOptions {
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
  baseEnv?: NodeJS.ProcessEnv;
  allowEnvironment?: readonly string[];
  allowConfig?: readonly string[];
  unsafe?: SimpleGitOptions['unsafe'];
  timeoutMs?: number;
  errors?: SimpleGitOptions['errors'];
}

export function sanitizeGitEnv(
  overrides: NodeJS.ProcessEnv = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !REPO_BINDING_ENV.test(key)) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  // a pushed refs/replace/* ref must never change what server-side git reads see
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

function buildAllowEnvironment(env: Record<string, string>, extra?: readonly string[]): string[] {
  const allowed = new Set<string>(DEFAULT_GIT_ALLOW_ENVIRONMENT);
  for (const key of Object.keys(env)) {
    allowed.add(key);
  }
  if (extra) {
    for (const key of extra) allowed.add(key);
  }
  return [...allowed];
}

/**
 * Create a `simple-git` instance configured with `strict: true`, an explicit
 * `allowEnvironment` allowlist (including `HOME` and `XDG_CONFIG_HOME`), and a
 * custom `errors` hook that rejects any non-zero exit code even when `stderr`
 * is empty (e.g. `merge-tree`, `merge-base --is-ancestor`, `show-ref --quiet`).
 */
function bufferChunksToString(chunks: readonly Uint8Array[]): string {
  return Buffer.concat(chunks).toString('utf8');
}

export const DEFAULT_GIT_ALLOW_CONFIG: readonly string[] = [
  'transfer.hideRefs',
  'receive.hideRefs',
  'core.quotePath',
  'remote.origin.url',
];

export function createSimpleGit(opts: CreateSimpleGitOptions = {}): SimpleGit {
  const mergedEnv = sanitizeGitEnv(opts.env, opts.baseEnv);
  const allowEnvironment = buildAllowEnvironment(mergedEnv, opts.allowEnvironment);
  const allowConfig = [...new Set([...DEFAULT_GIT_ALLOW_CONFIG, ...(opts.allowConfig ?? [])])];
  const customErrors = opts.errors;

  const git = simpleGit({
    baseDir: opts.baseDir ?? process.cwd(),
    strict: true,
    allowEnvironment,
    allowConfig,
    ...(opts.unsafe !== undefined ? { unsafe: opts.unsafe } : {}),
    ...(opts.timeoutMs !== undefined ? { timeout: { block: opts.timeoutMs } } : {}),
    errors(error, result) {
      if (customErrors) {
        return customErrors(error, result);
      }
      if (error) return error;
      if (result.exitCode !== 0) {
        const detail =
          bufferChunksToString(result.stdErr).trim() ||
          bufferChunksToString(result.stdOut).trim() ||
          `git failed with exit code ${result.exitCode}`;
        return Buffer.from(detail);
      }
      return undefined;
    },
  });

  return git.env(mergedEnv);
}

function spawnGitProcess(args: string[], opts: RunGitOptions): Promise<GitRunResult> {
  if (opts.signal?.aborted) {
    return Promise.reject(createGitAbortError(opts.signal));
  }
  return new Promise((resolve, reject) => {
    const env = sanitizeGitEnv(opts.env, opts.baseEnv);
    const bounded = opts.timeoutMs !== undefined && opts.processGroupTimeout === true;
    const abortable = opts.signal !== undefined;
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env,
      windowsHide: true,
      detached: bounded || (abortable && process.platform !== 'win32'),
      ...(opts.timeoutMs !== undefined && !bounded ? { timeout: opts.timeoutMs } : {}),
    });

    let timedOut = false;
    let aborted = false;
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        }).on('error', () => child.kill(signal));
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    const releasePipes = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };

    const timers: NodeJS.Timeout[] = [];
    const schedule = (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      timers.push(timer);
    };
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      killGroup('SIGTERM');
      schedule(() => killGroup('SIGKILL'), TIMEOUT_KILL_GRACE_MS);
      schedule(releasePipes, TIMEOUT_KILL_GRACE_MS);
    };
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    const cleanup = () => {
      for (const timer of timers) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    if (bounded && opts.timeoutMs !== undefined) {
      schedule(() => {
        timedOut = true;
        killGroup('SIGTERM');
        schedule(() => killGroup('SIGKILL'), TIMEOUT_KILL_GRACE_MS);
      }, opts.timeoutMs);
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (err) => {
      cleanup();
      reject(aborted ? createGitAbortError(opts.signal) : err);
    });
    child.on('exit', () => {
      if (!timedOut && !aborted) return;
      killGroup('SIGKILL');
      schedule(releasePipes, TIMEOUT_KILL_GRACE_MS);
    });
    child.on('close', (code, signal) => {
      cleanup();
      if (aborted) {
        reject(createGitAbortError(opts.signal));
        return;
      }
      resolve({
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });

    // an in-flight stdin write becomes EPIPE when the child closes its read end early
    child.stdin.on('error', () => {});
    if (opts.stdin !== undefined) {
      child.stdin.end(Buffer.from(opts.stdin));
    } else if (!opts.processGroupTimeout) {
      child.stdin.end();
    }
  });
}

/**
 * Execute a git command via `simple-git` (or `spawn` when binary `stdin` or
 * detached process-group timeout handling is required) and return raw result.
 */
function extractExplicitConfigKeys(args: readonly string[]): string[] {
  const keys: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    let spec: string | undefined;
    if (arg === '-c' && i + 1 < args.length) {
      spec = args[++i];
    } else if (arg.startsWith('-c') && arg.length > 2) {
      spec = arg.slice(2);
    }
    if (spec !== undefined) {
      const eq = spec.indexOf('=');
      const key = (eq === -1 ? spec : spec.slice(0, eq)).trim().toLowerCase();
      if (key) keys.push(key);
    }
  }
  if (args[0] === 'config') {
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === undefined || arg.startsWith('-')) continue;
      const lower = arg.trim().toLowerCase();
      if (lower.includes('.')) keys.push(lower);
      break;
    }
  }
  return keys;
}

export async function runGit(args: string[], opts: RunGitOptions = {}): Promise<GitRunResult> {
  if (
    opts.stdin !== undefined ||
    opts.signal !== undefined ||
    (opts.timeoutMs !== undefined && opts.processGroupTimeout)
  ) {
    return spawnGitProcess(args, opts);
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let capturedExitCode: number | null = null;
  let capturedStdout: Buffer | null = null;
  let capturedStderr: string | null = null;
  const explicitConfigKeys = extractExplicitConfigKeys(args);
  const unsafe: SimpleGitOptions['unsafe'] = {};
  if (explicitConfigKeys.some((k) => k.startsWith('protocol.'))) {
    unsafe.allowUnsafeProtocolOverride = true;
  }
  if (explicitConfigKeys.some((k) => k.startsWith('url.'))) {
    unsafe.allowUnsafeUrlRewrite = true;
  }
  if (explicitConfigKeys.some((k) => k.startsWith('alias.'))) {
    unsafe.allowUnsafeAlias = true;
  }

  const git = createSimpleGit({
    baseDir: opts.cwd,
    env: opts.env,
    baseEnv: opts.baseEnv,
    allowConfig: explicitConfigKeys,
    ...(Object.keys(unsafe).length > 0 ? { unsafe } : {}),
    timeoutMs: opts.timeoutMs,
    errors(error, result) {
      capturedExitCode = result.exitCode;
      const outBuf = Buffer.concat(result.stdOut);
      const errText = bufferChunksToString(result.stdErr);
      capturedStdout = outBuf;
      capturedStderr = errText;
      if (error) return error;
      if (result.exitCode !== 0) {
        const detail =
          errText.trim() ||
          outBuf.toString('utf8').trim() ||
          `git failed with exit code ${result.exitCode}`;
        return Buffer.from(detail);
      }
      return undefined;
    },
  }).outputHandler((_cmd, stdout, stderr) => {
    stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
  });

  try {
    await git.raw(args);
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stdout: Buffer.concat(stdoutChunks),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    };
  } catch (err) {
    if (capturedExitCode !== null) {
      return {
        code: capturedExitCode,
        signal: null,
        timedOut: false,
        stdout: capturedStdout ?? Buffer.concat(stdoutChunks),
        stderr: capturedStderr ?? Buffer.concat(stderrChunks).toString('utf8'),
      };
    }
    throw err;
  }
}

const GITHUB_PUSH_DENIED_RE = /permission to\s+([^\s/]+)\/([^\s/]+?)(?:\.git)?\s+denied\b/i;
const GITHUB_PUSH_403_RE = /\breturned error:\s*403\b|\bhttp\s*403\b/i;

export function isGithubPushPermissionDenied(message: string): boolean {
  return GITHUB_PUSH_DENIED_RE.test(message) || GITHUB_PUSH_403_RE.test(message);
}

export function diagnoseGithubPush403(
  message: string,
  opts?: { appSlug?: string | null; reason?: string | null },
): string | null {
  if (!isGithubPushPermissionDenied(message)) return null;
  const match = GITHUB_PUSH_DENIED_RE.exec(message);
  const owner = match?.[1] ?? null;
  const repo = match?.[2] ?? null;
  const target = owner !== null && repo !== null ? `${owner}/${repo}` : 'the target repository';
  const slug =
    typeof opts?.appSlug === 'string' && opts.appSlug.trim() !== ''
      ? opts.appSlug.trim()
      : 'cairnwright';
  const installUrl = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
  const reasonNote =
    opts?.reason === 'github-repository-renamed'
      ? ' The repository appears to have been renamed or transferred; update the project repository slug.'
      : opts?.reason === 'repo-not-installed'
        ? ` The GitHub App "${slug}" is not installed on ${target}.`
        : '';
  const ownerHint = owner !== null ? ` under "${owner}"` : '';
  return `GitHub rejected pushing to ${target} (403).${reasonNote} If the repository was transferred or belongs to an organization, install the GitHub App "${slug}"${ownerHint} at ${installUrl} and verify the project repository name matches GitHub.`;
}

export function gitFailureMessage(
  subcommand: string | undefined,
  r: {
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    stdout: string | Buffer;
    stderr: string;
  },
  timeoutMs: number | undefined,
): string {
  const stdoutText = typeof r.stdout === 'string' ? r.stdout : r.stdout.toString('utf8');
  const text = r.stderr.trim() || stdoutText.trim();
  const tail = text.split('\n').slice(-FAILURE_TAIL_LINES).join('\n');
  const status =
    r.code !== null
      ? `exit ${r.code}`
      : `signal ${r.signal ?? 'unknown'}${r.timedOut ? `, timed out after ${timeoutMs} ms` : ''}`;
  const base = `git ${subcommand ?? ''} failed (${status}): ${tail}`;
  if (subcommand === 'push') {
    const diagnosis = diagnoseGithubPush403(tail);
    if (diagnosis !== null) return `${base}\n${diagnosis}`;
  }
  return base;
}

export async function runGitOk(args: string[], opts: RunGitOptions = {}): Promise<string> {
  const r = await runGit(args, opts);
  if (r.code === 0) return r.stdout.toString('utf8').trim();
  throw new Error(gitFailureMessage(args[0], r, opts.timeoutMs));
}

/**
 * Idempotently remove a git worktree: runs `git worktree remove --force`,
 * prunes stale worktree admin metadata (`git worktree prune`), and removes any
 * residual worktree directory on disk (fixing `orca#21763`).
 */
export async function removeWorktree(
  repoDir: string,
  worktreeDir: string,
  opts: { env?: NodeJS.ProcessEnv; baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  if (existsSync(repoDir)) {
    const git = createSimpleGit({
      baseDir: repoDir,
      env: opts.env,
      baseEnv: opts.baseEnv,
      timeoutMs,
    });
    try {
      await git.raw(['worktree', 'remove', '--force', worktreeDir]);
    } catch {
      // Idempotent: worktree may already be unregistered or missing on disk
    }
    try {
      await git.raw(['worktree', 'prune']);
    } catch {
      // Ignore if repoDir is no longer a valid git repository
    }
  }
  rmSync(worktreeDir, { recursive: true, force: true });
}

export async function isAncestor(
  dir: string,
  ancestor: string,
  commit: string,
  opts: { env?: NodeJS.ProcessEnv; baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<boolean> {
  const git = createSimpleGit({
    baseDir: dir,
    env: opts.env,
    baseEnv: opts.baseEnv,
    timeoutMs: opts.timeoutMs ?? META_TIMEOUT_MS,
  });
  try {
    await git.raw(['merge-base', '--is-ancestor', '--end-of-options', ancestor, commit]);
    return true;
  } catch {
    return false;
  }
}

export async function showRefExists(
  dir: string,
  ref: string,
  opts: { env?: NodeJS.ProcessEnv; baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<boolean> {
  const git = createSimpleGit({
    baseDir: dir,
    env: opts.env,
    baseEnv: opts.baseEnv,
    timeoutMs: opts.timeoutMs ?? META_TIMEOUT_MS,
  });
  try {
    await git.raw(['show-ref', '--verify', '--quiet', '--end-of-options', ref]);
    return true;
  } catch {
    return false;
  }
}

export function isSafeRepoPath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\0')) return false;
  return !path.split('/').includes('..');
}

export function looksBinary(buf: Uint8Array): boolean {
  return buf.subarray(0, 8000).includes(0);
}

function parseLsTreeLines(stdout: Buffer): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (const line of stdout.toString('utf8').split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const meta = line.slice(0, tab).split(/\s+/);
    const path = line.slice(tab + 1);
    if (meta[1] !== 'tree' && meta[1] !== 'blob') continue;
    const type = meta[1] === 'tree' ? 'tree' : 'blob';
    const rawSize = meta[3];
    const size = rawSize !== undefined && rawSize !== '-' ? Number.parseInt(rawSize, 10) : null;
    const name = path.split('/').filter(Boolean).pop() ?? path;
    entries.push({
      name,
      path,
      type,
      size: Number.isNaN(size) ? null : size,
    });
  }
  return entries;
}

export async function lsFilesRecursive(dir: string, commit: string): Promise<GitTreeEntry[]> {
  const r = await runGit(['ls-tree', '-r', '-t', '-l', commit, '--'], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  if (r.code !== 0) return [];
  return parseLsTreeLines(r.stdout);
}

export interface GitTreeChange {
  path: string;
  status: string;
  mode: string;
  sha: string;
  size: number | null;
}

const SERVER_COMMIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'cairn-git',
  GIT_AUTHOR_EMAIL: 'git@localhost',
  GIT_COMMITTER_NAME: 'cairn-git',
  GIT_COMMITTER_EMAIL: 'git@localhost',
};

function requireFullSha(...shas: string[]): void {
  for (const sha of shas) if (!FULL_SHA.test(sha)) throw new Error(`unsafe commit: ${sha}`);
}

async function objectSizes(dir: string, shas: string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (shas.length === 0) return sizes;
  const r = await runGit(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
    cwd: dir,
    stdin: Buffer.from(`${shas.join('\n')}\n`),
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(`git cat-file failed: ${r.stderr}`);
  for (const line of r.stdout.toString('utf8').split('\n')) {
    const [sha, type, size] = line.split(' ');
    if (sha !== undefined && type === 'blob' && size !== undefined) sizes.set(sha, Number(size));
  }
  return sizes;
}

export async function diffTreeChanges(
  dir: string,
  base: string,
  head: string,
): Promise<GitTreeChange[]> {
  requireFullSha(base, head);
  const r = await runGit(['diff-tree', '-r', '-z', '--no-renames', base, head], {
    cwd: dir,
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new Error(`git diff-tree failed: ${r.stderr}`);
  const parts = r.stdout.toString('utf8').split('\0');
  const raw: Omit<GitTreeChange, 'size'>[] = [];
  for (let i = 0; i + 1 < parts.length && parts[i] !== ''; i += 2) {
    const [, mode, , sha, status] = (parts[i] ?? '').slice(1).split(' ');
    const path = parts[i + 1];
    if (mode === undefined || sha === undefined || status === undefined || !path) {
      throw new Error('Unreadable git diff-tree output');
    }
    raw.push({ path, status, mode, sha });
  }
  const sizes = await objectSizes(
    dir,
    raw.filter((c) => c.status !== 'D').map((c) => c.sha),
  );
  return raw.map((c) => ({ ...c, size: sizes.get(c.sha) ?? null }));
}

export async function commitTree(
  dir: string,
  treeish: string,
  parent: string,
  message: string,
): Promise<string> {
  requireFullSha(parent);
  const r = await runGit(['commit-tree', treeish, '-p', parent, '-m', message], {
    cwd: dir,
    env: SERVER_COMMIT_ENV,
    timeoutMs: META_TIMEOUT_MS,
  });
  const sha = r.stdout.toString('utf8').trim();
  if (r.code !== 0 || !FULL_SHA.test(sha)) throw new Error(`git commit-tree failed: ${r.stderr}`);
  return sha;
}

export async function swapBranchRef(
  dir: string,
  branch: string,
  next: string,
  expected: string,
): Promise<boolean> {
  requireFullSha(next, expected);
  if (!/^[\w./-]+$/.test(branch)) throw new Error(`unsafe branch: ${branch}`);
  const r = await runGit(['update-ref', `refs/heads/${branch}`, next, expected], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  return r.code === 0;
}

export const systemGitOps: GitOps = {
  async isAncestor(dir, ancestor, commit) {
    return isAncestor(dir, ancestor, commit);
  },

  async updateBranchRef(dir, branch, commit) {
    if (!/^[\w./-]+$/.test(branch) || !/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new Error(`unsafe ref update: ${branch} ${commit}`);
    }
    const r = await runGit(['update-ref', `refs/heads/${branch}`, commit], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) throw new Error(`git update-ref failed: ${r.stderr}`);
  },

  async denyPushes(dir, refPrefixes) {
    for (const prefix of refPrefixes) {
      if (!/^refs\/[\w./-]+$/.test(prefix)) throw new Error(`unsafe ref prefix: ${prefix}`);
      const r = await runGit(['config', '--add', 'receive.hideRefs', prefix], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      if (r.code !== 0) throw new Error(`git config receive.hideRefs failed: ${r.stderr}`);
    }
  },

  async resolveCommit(dir, ref) {
    const r = await runGit(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return null;
    const sha = r.stdout.toString('utf8').trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  },

  async isGitRepo(dir) {
    try {
      const r = await runGit(['rev-parse', '--show-toplevel'], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      if (r.code !== 0) return false;
      const toplevel = r.stdout.toString('utf8').trim();
      return toplevel !== '' && realpathSync(toplevel) === realpathSync(dir);
    } catch {
      return false;
    }
  },

  async lsTree(dir, commit, subPath) {
    const args = ['ls-tree', '-l', commit];
    if (subPath !== undefined && subPath !== '') {
      if (!isSafeRepoPath(subPath)) throw new Error(`unsafe path: ${subPath}`);
      args.push('--', subPath.endsWith('/') ? subPath : `${subPath}/`);
    }
    const r = await runGit(args, { cwd: dir, timeoutMs: META_TIMEOUT_MS });
    if (r.code !== 0) return [];
    return parseLsTreeLines(r.stdout);
  },

  async readFileAt(dir, commit, path): Promise<GitFileAtRef | null> {
    if (!isSafeRepoPath(path)) throw new Error(`unsafe path: ${path}`);
    const r = await runGit(['cat-file', 'blob', `${commit}:${path}`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return null;
    return { size: r.stdout.byteLength, content: new Uint8Array(r.stdout) };
  },

  async localCompareFiles(dir: string, base: string, head: string): Promise<CompareFile[]> {
    for (const sha of [base, head]) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`unsafe local compare commit: ${sha}`);
    }
    const args = [
      '--literal-pathspecs',
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
    ];
    const nameResult = await runGit(
      [...args, '--name-status', '-z', '--find-renames', `${base}...${head}`, '--'],
      { cwd: dir, timeoutMs: 30_000 },
    );
    if (nameResult.code !== 0) throw new Error(`git diff failed: ${nameResult.stderr}`);
    const parts = nameResult.stdout.toString('utf8').split('\0');
    const files: CompareFile[] = [];
    for (let i = 0; i < parts.length && parts[i] !== ''; ) {
      const status = parts[i++] ?? '';
      const first = parts[i++];
      const renamed = status.startsWith('R');
      const filename = renamed ? parts[i++] : first;
      if (!filename || !first) throw new Error('Unreadable local diff');
      const paths = renamed ? [first, filename] : [filename];
      const numstat = await runGit([...args, '--numstat', `${base}...${head}`, '--', ...paths], {
        cwd: dir,
        timeoutMs: 30_000,
      });
      if (numstat.code !== 0) throw new Error(`git diff failed: ${numstat.stderr}`);
      const [added, removed] = numstat.stdout.toString('utf8').trim().split('\t');
      const diffResult = await runGit(
        [...args, '--unified=3', `${base}...${head}`, '--', ...paths],
        { cwd: dir, timeoutMs: 30_000 },
      );
      if (diffResult.code !== 0) throw new Error(`git diff failed: ${diffResult.stderr}`);
      const diff = diffResult.stdout.toString('utf8').replace(/\n$/, '');
      const hunk = diff.indexOf('\n@@');
      const patch = hunk === -1 ? null : diff.slice(hunk + 1);
      const shaResult = await runGit(
        ['rev-parse', '--verify', `${status === 'D' ? base : head}:${filename}`],
        { cwd: dir, timeoutMs: META_TIMEOUT_MS },
      );
      if (shaResult.code !== 0) throw new Error(`git rev-parse failed: ${shaResult.stderr}`);
      files.push({
        status: renamed
          ? 'renamed'
          : status === 'A'
            ? 'added'
            : status === 'D'
              ? 'removed'
              : 'modified',
        filename,
        previousFilename: renamed ? first : null,
        sha: shaResult.stdout.toString('utf8').trim(),
        additions: added === '-' ? 0 : Number(added),
        deletions: removed === '-' ? 0 : Number(removed),
        patchSha: patch === null ? null : createHash('sha256').update(patch, 'utf8').digest('hex'),
      });
    }
    return files;
  },

  async listBranches(dir) {
    const head = await runGit(['symbolic-ref', '--short', 'HEAD'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const defaultBranch = head.code === 0 ? head.stdout.toString('utf8').trim() || null : null;
    const refs = await runGit(['for-each-ref', 'refs/heads', '--format=%(refname:short)'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const branches: GitRefInfo[] = refs.stdout
      .toString('utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((name) => ({ name, isDefault: name === defaultBranch }));
    return { defaultBranch, branches };
  },
};

const CREDENTIAL_HELPER =
  `!f() { p=; h=; while IFS= read -r l; do case "$l" in protocol=*) p=\${l#protocol=} ;; host=*) h=\${l#host=} ;; esac; done; ` +
  'if test "$1" = get && test "$h" = "$CAIRN_GIT_CRED_HOST" && ' +
  '{ test "$p" = "$CAIRN_GIT_CRED_PROTOCOL" || { test "$p" = https && test "$CAIRN_GIT_CRED_PROTOCOL" = http; }; }; then ' +
  `printf 'username=%s\\npassword=%s\\n' "$CAIRN_GIT_CRED_USERNAME" "$CAIRN_GIT_CRED_PASSWORD"; fi; }; f`;

export function inheritedGitConfigCount(parent: NodeJS.ProcessEnv): number {
  const raw = parent.GIT_CONFIG_COUNT;
  if (raw === undefined || !/^[ \t\n\v\f\r]*\+?\d+$/.test(raw)) return 0;
  const n = Number(raw);
  for (let i = 0; i < n; i++) {
    if (parent[`GIT_CONFIG_KEY_${i}`] === undefined) return 0;
    if (parent[`GIT_CONFIG_VALUE_${i}`] === undefined) return 0;
  }
  return n;
}

interface CredentialScope {
  readonly protocol: string;
  readonly host: string;
  readonly keys: readonly string[];
}

const URL_MATCHABLE_HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/;

// Git matches `credential.<url>.*` by protocol, host and whole path segments, and treats
// `repo` and `repo.git` as different paths, so a repository scope lists both spellings.
// An http binding also covers the same host's https, where a server may redirect.
// Git never matches a URL key whose host has other characters (such as `_`), so such a
// host falls back to one host-wide helper; the helper still checks the host itself.
function credentialScope(url: string): CredentialScope | null {
  const m = /^(https?):\/\/(?:[^@/?#]*@)?([^/?#]+)([^?#]*)/.exec(url);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  const host = m[2];
  if (!URL_MATCHABLE_HOST.test(host)) {
    return { protocol: m[1], host, keys: ['credential.helper'] };
  }
  const path = (m[3] ?? '').replace(/\/+$/, '').replace(/\.git$/, '');
  const protocols = m[1] === 'http' ? ['http', 'https'] : [m[1]];
  const keys = protocols.flatMap((protocol) => {
    const base = `${protocol}://${host}${path}`;
    return (path === '' ? [base] : [base, `${base}.git`]).map(
      (context) => `credential.${context}.helper`,
    );
  });
  return { protocol: m[1], host, keys };
}

export function gitCredentialEnv(
  cred: BoundGitCredentials,
  parent: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const n = inheritedGitConfigCount(parent);
  if (/[\r\n\0]/.test(cred.username + cred.password)) {
    throw new Error('per-step git credential contains a line break; refusing to pass it to git');
  }
  const scope = credentialScope(cred.url);
  if (scope === null) return { GIT_TERMINAL_PROMPT: '0' };
  const helper = cred.passwordFile
    ? CREDENTIAL_HELPER.replace('"$CAIRN_GIT_CRED_PASSWORD"', '"$(cat -- "$CAIRN_GIT_CRED_FILE")"')
    : CREDENTIAL_HELPER;
  const config: NodeJS.ProcessEnv = {};
  let i = n;
  for (const key of scope.keys) {
    config[`GIT_CONFIG_KEY_${i}`] = key;
    config[`GIT_CONFIG_VALUE_${i}`] = '';
    config[`GIT_CONFIG_KEY_${i + 1}`] = key;
    config[`GIT_CONFIG_VALUE_${i + 1}`] = helper;
    i += 2;
  }
  return {
    GIT_CONFIG_COUNT: String(i),
    ...config,
    CAIRN_GIT_CRED_PROTOCOL: scope.protocol,
    CAIRN_GIT_CRED_HOST: scope.host,
    CAIRN_GIT_CRED_USERNAME: cred.username,
    ...(cred.passwordFile
      ? { CAIRN_GIT_CRED_FILE: cred.passwordFile }
      : { CAIRN_GIT_CRED_PASSWORD: cred.password }),
    GIT_TERMINAL_PROMPT: '0',
  };
}

export function machineGitEnv(): NodeJS.ProcessEnv {
  return { GIT_TERMINAL_PROMPT: '0' };
}

export function commitEnv(identity: CommitIdentity): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

export function isGitAuthFailure(message: string): boolean {
  return (
    /authentication failed/i.test(message) ||
    /invalid username or token/i.test(message) ||
    /could not read username/i.test(message) ||
    /terminal prompts disabled/i.test(message) ||
    /http basic: access denied/i.test(message) ||
    /http 401\b/i.test(message) ||
    /returned error: 401\b/.test(message)
  );
}

const GIT_PERMANENT_FAILURE_PATTERNS: readonly RegExp[] = [
  /returned error: (?:403|404)\b/,
  /\berror: (?:403|404)\b/,
  /remote rejected/,
  /ssl certificate problem/,
  /server certificate verification failed/,
  /repository not found/,
  /repository '[^']*' does not exist/,
  /does not appear to be a git repository/,
  /not a git repository/,
];

export function isPushRejectedNoFastForward(message: string): boolean {
  if (isGitAuthFailure(message)) return false;
  return /(?:non-fast-forward|fetch first)/.test(message);
}

export function isGitWorkflowPermissionRejection(message: string): boolean {
  return /without [`'"]?workflows[`'"]? permission/i.test(message);
}

export function isGitPermanentFailure(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    isGitWorkflowPermissionRejection(message) ||
    GIT_PERMANENT_FAILURE_PATTERNS.some((re) => re.test(lower))
  );
}

export function isGitTransientNetFailure(message: string): boolean {
  if (isGitAuthFailure(message)) return false;
  return !isGitPermanentFailure(message);
}

export class GitPushHookError extends Error {
  constructor(output: string) {
    super(output);
    this.name = 'GitPushHookError';
  }
}

export type GitFallbackReason = string;

export interface GitCredentialFallbackOpts {
  what: string;
  allowMachineFallback: boolean;
  onFallback?: (reason: GitFallbackReason) => void;
  refresh?: () => Promise<BoundGitCredentials>;
  signal?: AbortSignal;
}

export async function withGitCredentialFallback(
  op: (cred: BoundGitCredentials | null) => Promise<void>,
  cred: BoundGitCredentials | null,
  opts: GitCredentialFallbackOpts,
): Promise<GitCredentialSource> {
  if (opts.signal?.aborted) throw createGitAbortError(opts.signal);
  if (cred === null) {
    await op(null);
    return 'machine';
  }
  const previousPassword = cred.password;
  try {
    await op(cred);
    return 'integration';
  } catch (err) {
    if (opts.signal?.aborted || isGitAbortError(err)) throw err;
    let first = err instanceof Error ? err.message : String(err);
    let activeErr: unknown = err;
    let activeKind = cred.kind;
    if (opts.refresh && isGitAuthFailure(first)) {
      if (cred.kind === 'app') {
        const fresh = await opts.refresh();
        if (fresh.kind !== 'app') throw new Error('App credential refresh unavailable');
        await op(fresh);
        return 'integration';
      }
      const fresh = await opts.refresh().catch(() => null);
      if (fresh !== null && fresh.kind === 'app') {
        activeKind = 'app';
      } else if (fresh !== null && fresh.password !== previousPassword) {
        try {
          await op(fresh);
          return 'integration';
        } catch (retryErr) {
          activeErr = retryErr;
          first = retryErr instanceof Error ? retryErr.message : String(retryErr);
        }
      }
    }
    if (
      cred.kind === 'app' ||
      activeKind === 'app' ||
      activeErr instanceof GitPushHookError ||
      !opts.allowMachineFallback ||
      !isGitAuthFailure(first)
    ) {
      throw activeErr;
    }
    opts.onFallback?.(first);
    try {
      await op(null);
      return 'machine';
    } catch (err2) {
      if (err2 instanceof GitPushHookError) throw err2;
      const second = err2 instanceof Error ? err2.message : String(err2);
      throw new Error(
        `git ${opts.what} authentication failed on both credential paths — ` +
          `per-step token: ${first}; machine credentials: ${second}`,
      );
    }
  }
}

export const GIT_NET_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000] as const;

async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) throw createGitAbortError(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createGitAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withGitNetRetries<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= GIT_NET_RETRY_DELAYS_MS.length; i++) {
    if (signal?.aborted) throw createGitAbortError(signal);
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted || isGitAbortError(err)) throw err;
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.startsWith(RETRY_PARKED_MARK) ||
        err instanceof GitPushHookError ||
        isGitAuthFailure(msg)
      ) {
        break;
      }
      if (isPushRejectedNoFastForward(msg) || !isGitTransientNetFailure(msg)) break;
      const delay = GIT_NET_RETRY_DELAYS_MS[i];
      if (delay === undefined) break;
      await abortableSleep(delay, signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
