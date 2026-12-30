import { lstatSync } from 'node:fs';
import { BRAND, isTaskBranchName, publishedBranchRef, TASK_BRANCH_PREFIX } from '@cairn/shared';
import {
  gitFailureMessage as sharedGitFailureMessage,
  runGit as sharedRunGit,
} from '@cairn/shared/git';
import { childEnv } from '../../machine/child-env.js';
import { loopbackNoProxy } from '../../machine/proxy.js';

export interface GitRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

const LOOPBACK_URL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const FAILURE_TAIL_LINES = 40;

export const META_TIMEOUT_MS = 30_000;
export const PATHSPEC_CHUNK = 200;
export const CHECKOUT_TIMEOUT_MS = 300_000;
export const NET_TIMEOUT_MS = 480_000;
export const BRANCH_SCAN_SKEW_MS = 2_000;
export const BRANCH_SCAN_MAX_REVS = 20;

export { publishedBranchRef, TASK_BRANCH_PREFIX };

export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export function daemonBaseEnv(): Record<string, string> {
  const env = childEnv();
  const noProxy = LOOPBACK_URL_HOSTS.reduce<string | undefined>(
    (merged, host) => loopbackNoProxy({ NO_PROXY: merged }, `http://${host}`),
    env.NO_PROXY ?? env.no_proxy,
  );
  return {
    ...env,
    ...(noProxy !== undefined ? { NO_PROXY: noProxy, no_proxy: noProxy } : {}),
  };
}

export async function runGit(
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    input?: string;
    signal?: AbortSignal;
  } = {},
): Promise<GitRunResult> {
  const r = await sharedRunGit(args, {
    cwd: opts.cwd,
    env: opts.env,
    baseEnv: daemonBaseEnv(),
    ...(opts.input !== undefined ? { stdin: Buffer.from(opts.input) } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs !== undefined
      ? { timeoutMs: opts.timeoutMs, processGroupTimeout: true }
      : {}),
  });
  return {
    code: r.code,
    signal: r.signal,
    timedOut: r.timedOut,
    stdout: r.stdout.toString('utf8'),
    stderr: r.stderr,
  };
}

export function outputTail(r: GitRunResult): string {
  const text = r.stderr.trim() || r.stdout.trim();
  return text.split('\n').slice(-FAILURE_TAIL_LINES).join('\n');
}

export function gitFailureMessage(
  subcommand: string | undefined,
  r: GitRunResult,
  timeoutMs: number | undefined,
): string {
  return sharedGitFailureMessage(subcommand, r, timeoutMs);
}

export async function runGitOk(
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    input?: string;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const r = await runGit(args, opts);
  if (r.code === 0) return r.stdout.trim();
  throw new Error(gitFailureMessage(args[0], r, opts.timeoutMs));
}

export function isTaskOwnedBranch(branch: string, expectedBranch?: string): boolean {
  return (
    (branch.startsWith(TASK_BRANCH_PREFIX) && branch.length > TASK_BRANCH_PREFIX.length) ||
    (branch.startsWith(BRAND.branchPrefix) && branch.length > BRAND.branchPrefix.length) ||
    (expectedBranch !== undefined && branch === expectedBranch && isTaskBranchName(branch))
  );
}
