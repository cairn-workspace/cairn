import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  type BoundGitCredentials,
  BRAND,
  type CommitIdentity,
  RETRY_PARKED_MARK,
} from '@cairn/shared';
import {
  commitEnv,
  GIT_NET_RETRY_DELAYS_MS,
  type GitCredentialFallbackOpts,
  type GitFallbackReason,
  GitPushHookError,
  gitCredentialEnv,
  inheritedGitConfigCount,
  isPushRejectedNoFastForward,
  machineGitEnv,
  removeWorktree,
  gitFailureMessage as sharedGitFailureMessage,
  isAncestor as sharedIsAncestor,
  runGit as sharedRunGit,
  withGitCredentialFallback,
  withGitNetRetries,
} from '@cairn/shared/git';
import { repositoryCacheRefPrefix } from '@cairn/shared/repo-cache';
import { childEnv } from './child-env.js';
import { loopbackNoProxy } from './proxy.js';

export {
  commitEnv,
  GIT_NET_RETRY_DELAYS_MS,
  type GitCredentialFallbackOpts,
  type GitFallbackReason,
  GitPushHookError,
  gitCredentialEnv,
  machineGitEnv,
  removeWorktree,
  withGitCredentialFallback,
  withGitNetRetries,
};

export interface GitRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

const LOOPBACK_URL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const FAILURE_TAIL_LINES = 40;

function daemonBaseEnv(): Record<string, string> {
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
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {},
): Promise<GitRunResult> {
  const r = await sharedRunGit(args, {
    cwd: opts.cwd,
    env: opts.env,
    baseEnv: daemonBaseEnv(),
    ...(opts.input !== undefined ? { stdin: Buffer.from(opts.input) } : {}),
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

function outputTail(r: GitRunResult): string {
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
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {},
): Promise<string> {
  const r = await runGit(args, opts);
  if (r.code === 0) return r.stdout.trim();
  throw new Error(gitFailureMessage(args[0], r, opts.timeoutMs));
}

const META_TIMEOUT_MS = 30_000;
const PATHSPEC_CHUNK = 200;
const CHECKOUT_TIMEOUT_MS = 300_000;
const NET_TIMEOUT_MS = 480_000;

const BRANCH_SCAN_SKEW_MS = 2_000;
const BRANCH_SCAN_MAX_REVS = 20;

export const PUBLISHED_BRANCH_REF_PREFIX = 'refs/cairn/published/';
export const TASK_BRANCH_PREFIX = 'cairn/task-';

export function isTaskOwnedBranch(branch: string): boolean {
  return (
    (branch.startsWith(TASK_BRANCH_PREFIX) && branch.length > TASK_BRANCH_PREFIX.length) ||
    (branch.startsWith(BRAND.branchPrefix) && branch.length > BRAND.branchPrefix.length)
  );
}

export function publishedBranchRef(branch: string): string {
  return `${PUBLISHED_BRANCH_REF_PREFIX}${branch}`;
}

export async function landGitSquash(input: {
  dir: string;
  branch: string;
  currentBranch: string;
  base: string;
  commit: string;
  receipt: string;
}): Promise<'landed' | 'stale' | 'dirty'> {
  const { dir, branch, currentBranch, base, commit, receipt } = input;
  let headPin = '';
  if (currentBranch !== branch) {
    const tip = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (tip.code !== 0) return 'dirty';
    headPin = `verify HEAD ${tip.stdout.trim()}\n`;
  }
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['update-ref', '--no-deref', '--stdin'], {
      cwd: dir,
      env: childEnv(),
    });
    const decoder = new StringDecoder('utf8');
    let output = '';
    let preparing = false;
    let dirty = false;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, META_TIMEOUT_MS);
    timer.unref();
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(dirty ? 'dirty' : code === 0 ? 'landed' : 'stale');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 64 * 1024) {
        output += decoder.write(chunk);
      }
      if (preparing || !output.includes('prepare: ok\n')) return;
      preparing = true;
      void (async () => {
        try {
          if ((await gitPrim.currentBranch(dir)) !== currentBranch)
            throw new Error('Checkout changed');
          const status = await runGitOk(['status', '--porcelain', '--untracked-files=all'], {
            cwd: dir,
            env: { GIT_OPTIONAL_LOCKS: '0' },
            timeoutMs: META_TIMEOUT_MS,
          });
          if (status !== '') throw new Error('Worktree changed');
          if (currentBranch === branch)
            await runGitOk(['read-tree', '-m', '-u', base, commit], {
              cwd: dir,
              timeoutMs: META_TIMEOUT_MS,
            });
          child.stdin.end('commit\n');
        } catch {
          dirty = true;
          child.stdin.end('abort\n');
        }
      })();
    });
    child.stdin.write(
      `start\n${headPin}update refs/heads/${branch} ${commit} ${base}\nupdate ${receipt} ${commit}\nprepare\n`,
    );
  });
}

export async function rebaseCommitterEnv(
  dir: string,
  branch: string,
  identity: CommitIdentity | null | undefined,
): Promise<NodeJS.ProcessEnv> {
  let chosen = identity ?? null;
  if (chosen === null) {
    const meta = await runGit(['show', '-s', '--format=%cn%x00%ce', `refs/heads/${branch}`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const [name, email] = meta.stdout.split('\0');
    if (meta.code === 0 && name !== undefined && email !== undefined) {
      chosen = { name: name.trim(), email: email.trim() };
    }
  }
  return chosen === null ? {} : commitEnv(chosen);
}

export async function rebaseBranchOntoPublishedTip(
  dir: string,
  branch: string,
  remoteTip: string,
  env: NodeJS.ProcessEnv,
): Promise<{ head: string } | { error: string }> {
  const current = await runGit(['branch', '--show-current'], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  const checkedOut = current.stdout.trim();
  if (current.code !== 0 || checkedOut !== branch) {
    return {
      error: `the checked-out branch is ${checkedOut === '' ? 'a detached commit' : checkedOut}, not ${branch}`,
    };
  }
  const branchRef = `refs/heads/${branch}`;
  let cut: string | null = null;
  for (const candidate of ['refs/remotes/origin/HEAD', remoteTip]) {
    const probe = await runGit(['merge-base', '--end-of-options', branchRef, candidate], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const sha = probe.stdout.trim();
    if (probe.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      cut = sha;
      break;
    }
  }
  if (cut === null) return { error: `${branch} and the published tip share no history` };
  const rebase = await runGit(
    ['rebase', '--rebase-merges', '--autostash', '--onto', remoteTip, cut, branch],
    { cwd: dir, env, timeoutMs: CHECKOUT_TIMEOUT_MS },
  );
  if (rebase.code !== 0) {
    await runGit(['rebase', '--abort'], { cwd: dir, env, timeoutMs: META_TIMEOUT_MS });
    return { error: outputTail(rebase) };
  }
  const head = await runGit(['rev-parse', '--verify', '--end-of-options', branchRef], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  const headSha = head.stdout.trim();
  if (head.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) {
    return { error: 'the rebased branch tip could not be read back' };
  }
  return { head: headSha };
}

export const gitPrim = {
  async clone(
    url: string,
    dir: string,
    cred: BoundGitCredentials | null,
    options: { bare?: boolean; partial?: boolean } = {},
  ): Promise<void> {
    const env = cred ? gitCredentialEnv(cred) : machineGitEnv();
    if (!options.bare) {
      await runGitOk(['clone', '--end-of-options', url, dir], {
        env,
        timeoutMs: NET_TIMEOUT_MS,
      });
      return;
    }
    const usePartial = options.partial ?? /^https?:\/\/|^ssh:\/\/|^git@/i.test(url);
    if (usePartial) {
      const partialRes = await runGit(
        ['clone', '--bare', '--filter=blob:none', '--end-of-options', url, dir],
        { env, timeoutMs: NET_TIMEOUT_MS },
      );
      if (partialRes.code === 0) {
        await runGit(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
          cwd: dir,
          timeoutMs: META_TIMEOUT_MS,
        });
        return;
      }
      rmSync(dir, { recursive: true, force: true });
    }
    await runGitOk(['clone', '--bare', '--end-of-options', url, dir], {
      env,
      timeoutMs: NET_TIMEOUT_MS,
    });
    await runGit(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
  },

  async cloneBare(
    url: string,
    dir: string,
    cred: BoundGitCredentials | null,
    options: { partial?: boolean } = {},
  ): Promise<void> {
    await gitPrim.clone(url, dir, cred, { bare: true, ...options });
  },

  async fetch(
    repoDir: string,
    cred: BoundGitCredentials | null,
    options: { origin?: string; timeoutMs?: number } = {},
  ): Promise<void> {
    const origin = options.origin ?? (await gitPrim.originConfigUrl(repoDir));
    if (origin === null) throw new Error('repository has no origin for verified cache fetch');
    const prefix = repositoryCacheRefPrefix(origin);
    await runGitOk(
      [
        'fetch',
        '--atomic',
        '--prune',
        '--end-of-options',
        origin,
        '+refs/heads/*:refs/remotes/origin/*',
        `+refs/heads/*:${prefix}/heads/*`,
        `+refs/tags/*:${prefix}/tags/*`,
      ],
      {
        cwd: repoDir,
        env: cred ? gitCredentialEnv(cred) : machineGitEnv(),
        timeoutMs: options.timeoutMs ?? NET_TIMEOUT_MS,
      },
    );
    if ((await gitPrim.remoteHeadRef(repoDir)) !== null) return;
    const fetched = await runGit(
      ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/origin/'],
      { cwd: repoDir, timeoutMs: META_TIMEOUT_MS },
    );
    if (fetched.code !== 0 || fetched.stdout.trim() === '') return;
    if ((await gitPrim.originConfigUrl(repoDir)) !== origin) return;
    await gitPrim.remoteSetHeadAuto(repoDir, cred);
    if ((await gitPrim.remoteHeadRef(repoDir)) === null) {
      throw new Error(`git fetch left ${origin} without a resolvable default branch`);
    }
  },

  async remoteHeadRef(repoDir: string): Promise<string | null> {
    const r = await runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const target = r.stdout.trim();
    if (r.code !== 0 || target === '') return null;
    const resolved = await runGit(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', target],
      { cwd: repoDir, timeoutMs: META_TIMEOUT_MS },
    );
    return resolved.code === 0 && resolved.stdout.trim() !== '' ? target : null;
  },

  async remoteDefaultBranch(repoDir: string): Promise<string> {
    const name = (await gitPrim.remoteHeadRef(repoDir))?.replace(/^refs\/remotes\/origin\//, '');
    if (name !== undefined && name !== '') return name;
    return 'main';
  },

  async hasRemoteBranch(repoDir: string, branch: string): Promise<boolean> {
    const r = await runGit(['rev-parse', '--verify', `refs/remotes/origin/${branch}`], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    return r.code === 0;
  },

  async originConfigUrl(dir: string): Promise<string | null> {
    const r = await runGit(['config', '--get', 'remote.origin.url'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return null;
    const url = r.stdout.trim();
    return url === '' ? null : url;
  },

  async isGitDir(dir: string): Promise<boolean> {
    try {
      const r = await runGit(['rev-parse', '--show-toplevel'], {
        cwd: dir,
        env: { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined },
        timeoutMs: META_TIMEOUT_MS,
      });
      if (r.code !== 0) return false;
      const toplevel = r.stdout.trim();
      return toplevel !== '' && realpathSync(toplevel) === realpathSync(dir);
    } catch {
      return false;
    }
  },

  async setRemoteUrl(repoDir: string, url: string): Promise<void> {
    await runGitOk(['remote', 'set-url', 'origin', '--', url], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
  },

  async remoteSetHeadAuto(repoDir: string, cred: BoundGitCredentials | null): Promise<void> {
    await runGitOk(['remote', 'set-head', 'origin', '--auto'], {
      cwd: repoDir,
      env: cred ? gitCredentialEnv(cred) : machineGitEnv(),
      timeoutMs: NET_TIMEOUT_MS,
    });
  },

  async hasLocalBranch(repoDir: string, branch: string): Promise<boolean> {
    const r = await runGit(['rev-parse', '--verify', `refs/heads/${branch}`], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    return r.code === 0;
  },

  async countRemoteAhead(repoDir: string, branch: string): Promise<number> {
    const local = await gitPrim.hasLocalBranch(repoDir, branch);
    const range = local ? `refs/heads/${branch}..refs/remotes/origin/${branch}` : '';
    const args = local
      ? ['rev-list', '--count', range]
      : ['rev-list', '--count', `refs/remotes/origin/${branch}`];
    const r = await runGit(args, { cwd: repoDir, timeoutMs: META_TIMEOUT_MS });
    if (r.code !== 0) return 0;
    const n = Number.parseInt(r.stdout.trim(), 10);
    return Number.isNaN(n) ? 0 : n;
  },

  async readPublishedTip(dir: string, branch: string): Promise<string | null> {
    if (!isTaskOwnedBranch(branch)) return null;
    return this.resolveRef(dir, publishedBranchRef(branch));
  },

  async recordPublishedTip(dir: string, branch: string, sha: string): Promise<void> {
    if (!isTaskOwnedBranch(branch)) return;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return;
    const ref = publishedBranchRef(branch);
    const valid = await runGit(['check-ref-format', ref], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (valid.code !== 0) return;
    await runGitOk(['update-ref', ref, sha], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
  },

  async isPublishedBranchStale(
    repoDir: string,
    branch: string,
    remoteTip: string,
    defaultBranch: string,
  ): Promise<boolean> {
    const branchRef = `refs/heads/${branch}`;
    const [localTip, publishedLease] = await Promise.all([
      this.resolveRef(repoDir, branchRef),
      this.readPublishedTip(repoDir, branch),
    ]);
    if (
      publishedLease !== null &&
      localTip !== null &&
      localTip !== remoteTip &&
      publishedLease === remoteTip
    ) {
      return true;
    }
    const cherry = await runGit(['cherry', '--end-of-options', branchRef, remoteTip], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (cherry.code === 0) {
      const lines = cherry.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      if (lines.length > 0 && lines.every((l) => l.startsWith('- '))) {
        return true;
      }
    }
    const defaultRef = `refs/remotes/origin/${defaultBranch}`;
    const [localBaseRes, remoteBaseRes] = await Promise.all([
      runGit(['merge-base', '--end-of-options', branchRef, defaultRef], {
        cwd: repoDir,
        timeoutMs: META_TIMEOUT_MS,
      }),
      runGit(['merge-base', '--end-of-options', remoteTip, defaultRef], {
        cwd: repoDir,
        timeoutMs: META_TIMEOUT_MS,
      }),
    ]);
    const localBase = localBaseRes.stdout.trim();
    const remoteBase = remoteBaseRes.stdout.trim();
    if (
      localBaseRes.code === 0 &&
      remoteBaseRes.code === 0 &&
      localBase !== '' &&
      remoteBase !== '' &&
      localBase !== remoteBase
    ) {
      const anc = await runGit(
        ['merge-base', '--is-ancestor', '--end-of-options', remoteBase, localBase],
        { cwd: repoDir, timeoutMs: META_TIMEOUT_MS },
      );
      if (anc.code === 0) return true;
    }
    return false;
  },

  /**
   * True when every commit unique to localTip on top of baseRef is already on baseRef
   * (directly or as a squash/merged patch), so the local branch holds no unpublished work.
   */
  async localWorkAlreadyLanded(
    repoDir: string,
    localTip: string,
    baseRef: string,
  ): Promise<boolean> {
    const baseTip = await this.resolveRef(repoDir, baseRef);
    if (baseTip === null || localTip === baseTip) return false;
    if (await this.isAncestor(repoDir, localTip, baseRef)) return true;
    const cherry = await runGit(['cherry', '--end-of-options', baseRef, localTip], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (cherry.code !== 0) return false;
    const lines = cherry.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return lines.length > 0 && lines.every((line) => line.startsWith('- '));
  },

  async worktreeAdd(
    repoDir: string,
    branch: string,
    dir: string,
    base: string | null,
  ): Promise<void> {
    const args =
      base !== null
        ? ['worktree', 'add', '-b', branch, dir, base]
        : ['worktree', 'add', dir, branch];
    await runGitOk(args, { cwd: repoDir, timeoutMs: CHECKOUT_TIMEOUT_MS });
  },

  async worktreeAddDetached(repoDir: string, dir: string, ref: string): Promise<void> {
    await runGitOk(['worktree', 'add', '--detach', dir, ref], {
      cwd: repoDir,
      timeoutMs: CHECKOUT_TIMEOUT_MS,
    });
  },

  async checkoutDetached(dir: string, ref: string): Promise<void> {
    await runGitOk(['checkout', '--detach', '--force', ref], {
      cwd: dir,
      timeoutMs: CHECKOUT_TIMEOUT_MS,
    });
  },

  async exportTree(repoDir: string, ref: string, dir: string): Promise<void> {
    const indexFile = join(dir, '.cairn-export-index');
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      await runGitOk(['read-tree', '--end-of-options', ref], {
        cwd: repoDir,
        env,
        timeoutMs: META_TIMEOUT_MS,
      });
      await runGitOk(['--work-tree', dir, 'checkout-index', '--all', '--force'], {
        cwd: repoDir,
        env,
        timeoutMs: CHECKOUT_TIMEOUT_MS,
      });
    } finally {
      rmSync(indexFile, { force: true });
    }
  },

  async worktreeRemoveForce(repoDir: string, dir: string): Promise<void> {
    await removeWorktree(repoDir, dir, {
      baseEnv: daemonBaseEnv(),
      timeoutMs: CHECKOUT_TIMEOUT_MS,
    });
  },

  async worktreePrune(repoDir: string): Promise<void> {
    await runGitOk(['worktree', 'prune'], { cwd: repoDir, timeoutMs: META_TIMEOUT_MS });
  },

  async branchDelete(repoDir: string, branch: string): Promise<void> {
    await runGitOk(['branch', '-D', branch], { cwd: repoDir, timeoutMs: META_TIMEOUT_MS });
  },

  async currentBranch(dir: string): Promise<string | null> {
    const r = await runGit(['branch', '--show-current'], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
    return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
  },

  async resetHard(dir: string, commit: string): Promise<void> {
    const oid = await runGitOk(
      ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`],
      { cwd: dir, timeoutMs: META_TIMEOUT_MS },
    );
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
      throw new Error(`git reset failed: resolved revision is not an object id (${oid})`);
    }
    await runGitOk(['reset', '--hard', oid], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
  },

  async cleanFd(dir: string): Promise<void> {
    await runGitOk(['clean', '-fd'], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
  },

  async dirtyPaths(dir: string): Promise<string[]> {
    const out = await runGit(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
      { cwd: dir, timeoutMs: META_TIMEOUT_MS },
    );
    if (out.code !== 0) throw new Error(gitFailureMessage('status', out, META_TIMEOUT_MS));
    return out.stdout
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
  },

  async trackedDirtyPaths(dir: string): Promise<string[]> {
    const out = await runGit(
      ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames'],
      { cwd: dir, timeoutMs: META_TIMEOUT_MS },
    );
    if (out.code !== 0) throw new Error(gitFailureMessage('status', out, META_TIMEOUT_MS));
    return out.stdout
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
  },

  async gitPath(dir: string, name: string): Promise<string> {
    const path = await runGitOk(['rev-parse', '--path-format=absolute', '--git-path', name], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    return path;
  },

  async addPaths(dir: string, paths: readonly string[]): Promise<void> {
    const indexed = await gitPrim.indexEntries(dir, paths);
    const addable = paths.filter(
      (path) => indexed.has(path) || existsSync(join(dir, path)) || isLink(join(dir, path)),
    );
    for (let i = 0; i < addable.length; i += PATHSPEC_CHUNK) {
      await runGitOk(['add', '--', ...addable.slice(i, i + PATHSPEC_CHUNK)], {
        cwd: dir,
        env: { GIT_LITERAL_PATHSPECS: '1' },
        timeoutMs: META_TIMEOUT_MS,
      });
    }
  },

  async stagedPathsContaining(
    dir: string,
    needle: string,
    paths: readonly string[],
  ): Promise<string[]> {
    if (paths.length === 0) return [];
    const r = await runGit(['grep', '--cached', '-l', '-F', '-e', needle, '--', ...paths], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return [];
    return r.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  },

  async unstagePath(dir: string, path: string): Promise<void> {
    await gitPrim.unstagePaths(dir, [path]);
  },

  async resetPathsToHead(dir: string, paths: readonly string[]): Promise<void> {
    for (let i = 0; i < paths.length; i += PATHSPEC_CHUNK) {
      const chunk = paths.slice(i, i + PATHSPEC_CHUNK);
      const tracked = new Set(
        (
          await runGitOk(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...chunk], {
            cwd: dir,
            env: { GIT_LITERAL_PATHSPECS: '1' },
            timeoutMs: META_TIMEOUT_MS,
          })
        )
          .split('\0')
          .filter((path) => path !== ''),
      );
      const restore = chunk.filter((path) => tracked.has(path));
      const drop = chunk.filter((path) => !tracked.has(path));
      if (restore.length > 0) {
        await runGitOk(['checkout', 'HEAD', '--', ...restore], {
          cwd: dir,
          env: { GIT_LITERAL_PATHSPECS: '1' },
          timeoutMs: META_TIMEOUT_MS,
        });
      }
      if (drop.length > 0) {
        await runGitOk(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...drop], {
          cwd: dir,
          env: { GIT_LITERAL_PATHSPECS: '1' },
          timeoutMs: META_TIMEOUT_MS,
        });
        for (const path of drop) rmSync(join(dir, path), { recursive: true, force: true });
      }
    }
  },

  async unstagePaths(dir: string, paths: readonly string[]): Promise<void> {
    for (let i = 0; i < paths.length; i += PATHSPEC_CHUNK) {
      await runGitOk(['reset', '-q', '--', ...paths.slice(i, i + PATHSPEC_CHUNK)], {
        cwd: dir,
        env: { GIT_LITERAL_PATHSPECS: '1' },
        timeoutMs: META_TIMEOUT_MS,
      });
    }
  },

  async indexEntries(dir: string, paths: readonly string[]): Promise<Map<string, string>> {
    const entries = new Map<string, string>();
    for (let i = 0; i < paths.length; i += PATHSPEC_CHUNK) {
      const out = await runGitOk(
        ['ls-files', '--stage', '-z', '--', ...paths.slice(i, i + PATHSPEC_CHUNK)],
        { cwd: dir, env: { GIT_LITERAL_PATHSPECS: '1' }, timeoutMs: META_TIMEOUT_MS },
      );
      for (const entry of out.split('\0')) {
        const tab = entry.indexOf('\t');
        if (tab < 0) continue;
        const path = entry.slice(tab + 1);
        const stage = entry.slice(0, tab);
        const prior = entries.get(path);
        entries.set(path, prior === undefined ? stage : `${prior},${stage}`);
      }
    }
    return entries;
  },

  async pathsContainingInRef(
    dir: string,
    ref: string,
    needle: string,
    paths: readonly string[],
  ): Promise<string[]> {
    if (paths.length === 0) return [];
    const r = await runGit(['grep', '-l', '-F', '-e', needle, ref, '--', ...paths], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return [];
    return r.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => {
        const sep = line.indexOf(':');
        return sep === -1 ? line : line.slice(sep + 1);
      });
  },

  async commit(
    dir: string,
    message: string,
    identity: CommitIdentity,
    hookBudgetMs: number,
  ): Promise<boolean> {
    const staged = await runGit(['diff', '--cached', '--quiet', '--exit-code'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (staged.code === 0) return false;
    if (staged.code !== 1) throw new Error(gitFailureMessage('diff', staged, META_TIMEOUT_MS));
    const r = await runGit(['commit', '-m', message], {
      cwd: dir,
      env: commitEnv(identity),
      timeoutMs: hookBudgetMs,
    });
    if (r.code === 0) return true;
    throw new Error(gitFailureMessage('commit', r, hookBudgetMs));
  },

  async head(dir: string): Promise<string | null> {
    const r = await runGit(['rev-parse', '--verify', 'HEAD'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return null;
    const sha = r.stdout.trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  },

  async resolveRef(dir: string, ref: string): Promise<string | null> {
    const r = await runGit(['rev-parse', '--verify', '--end-of-options', ref], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const sha = r.stdout.trim();
    return r.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null;
  },

  async push(
    dir: string,
    branch: string,
    cred: BoundGitCredentials | null,
    onAlreadyContained?: (local: string, remote: string) => void,
    identity?: CommitIdentity | null,
  ): Promise<void> {
    const env = cred ? gitCredentialEnv(cred) : machineGitEnv();
    const branchRef = `refs/heads/${branch}`;
    const branchHead = async (): Promise<string | null> => {
      const selected = await runGit(['rev-parse', '--verify', '--end-of-options', branchRef], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      const oid = selected.stdout.trim();
      return selected.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ? oid : null;
    };
    const local = await branchHead();
    const remoteAddress = async (): Promise<string | null> => {
      const address = await runGit(['remote', 'get-url', 'origin'], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      return address.code === 0 ? address.stdout : null;
    };
    const fetchUrl = await remoteAddress();
    const configuredUrls = await runGit(['config', '--null', '--get-all', 'remote.origin.url'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const rawFetchUrls = configuredUrls.stdout.split('\0').filter((url) => url !== '');
    const rawFetchUrl =
      configuredUrls.code === 0 && rawFetchUrls.length === 1 ? rawFetchUrls[0] : null;
    const pushUrls = await runGit(['remote', 'get-url', '--push', '--all', 'origin'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const traceDir = mkdtempSync(join(tmpdir(), 'cairn-push-'));
    const traceFile = join(traceDir, 'trace.jsonl');
    const attemptPush = () =>
      runGit(['push', '--end-of-options', 'origin', `${branchRef}:${branchRef}`], {
        cwd: dir,
        env: { ...env, GIT_TRACE2_EVENT: traceFile },
        timeoutMs: NET_TIMEOUT_MS,
      });
    const attemptOutput = (r: GitRunResult) =>
      [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n');
    const attemptFailure = (r: GitRunResult) =>
      new Error(
        `git push failed (${r.code ?? `signal ${r.signal ?? 'unknown'}`}): ${attemptOutput(r)}`,
      );
    const traceShowsHookRejection = (): boolean => {
      const hooks = new Set<number>();
      for (const line of readFileSync(traceFile, 'utf8').split('\n')) {
        if (line === '') continue;
        const event = JSON.parse(line) as {
          event?: string;
          child_class?: string;
          hook_name?: string;
          child_id?: number;
          code?: number;
          sid?: string;
        };
        if (event.sid?.includes('/')) continue;
        if (
          event.event === 'child_start' &&
          event.child_class === 'hook' &&
          event.hook_name === 'pre-push' &&
          event.child_id !== undefined
        ) {
          hooks.add(event.child_id);
        }
        if (
          event.event === 'child_exit' &&
          event.child_id !== undefined &&
          hooks.has(event.child_id) &&
          event.code !== undefined &&
          event.code !== 0
        ) {
          return true;
        }
      }
      return false;
    };
    try {
      const result = await attemptPush();
      if (result.code === 0) {
        if (local !== null) await this.recordPublishedTip(dir, branch, local);
        return;
      }
      const output = attemptOutput(result);
      if (traceShowsHookRejection()) throw new GitPushHookError(output);
      const rejection = attemptFailure(result);
      if (!isPushRejectedNoFastForward(output)) throw rejection;
      if (
        local === null ||
        (await branchHead()) !== local ||
        fetchUrl === null ||
        !/^[^\r\n]+\n$/.test(fetchUrl) ||
        rawFetchUrl == null ||
        /[\r\n]/.test(rawFetchUrl) ||
        pushUrls.code !== 0 ||
        pushUrls.stdout !== fetchUrl ||
        (await remoteAddress()) !== fetchUrl
      )
        throw rejection;
      const proofId = randomUUID();
      const proofRef = `refs/cairn/push-check/${proofId}`;
      const proofRemote = `cairn-proof-${proofId}`;
      const configIndex = inheritedGitConfigCount(env);
      let remote = '';
      try {
        const fetched = await runGit(
          [
            'fetch',
            '--quiet',
            '--no-write-fetch-head',
            '--refmap=',
            '--end-of-options',
            proofRemote,
            `${branchRef}:${proofRef}`,
          ],
          {
            cwd: dir,
            env: {
              ...env,
              GIT_CONFIG_COUNT: String(configIndex + 1),
              [`GIT_CONFIG_KEY_${configIndex}`]: `remote.${proofRemote}.url`,
              [`GIT_CONFIG_VALUE_${configIndex}`]: rawFetchUrl,
            },
            timeoutMs: NET_TIMEOUT_MS,
          },
        );
        if (fetched.code !== 0) throw rejection;
        const tip = await runGit(['rev-parse', '--verify', '--end-of-options', proofRef], {
          cwd: dir,
          timeoutMs: META_TIMEOUT_MS,
        });
        remote = tip.code === 0 ? tip.stdout.trim() : '';
      } finally {
        await runGitOk(['update-ref', '-d', proofRef], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(remote)) throw rejection;
      if ((await branchHead()) !== local || (await remoteAddress()) !== fetchUrl) throw rejection;
      if (
        (
          await runGit(['merge-base', '--is-ancestor', '--end-of-options', local, remote], {
            cwd: dir,
            timeoutMs: META_TIMEOUT_MS,
          })
        ).code === 0
      ) {
        await this.recordPublishedTip(dir, branch, remote);
        onAlreadyContained?.(local, remote);
        return;
      }
      const lease = await this.readPublishedTip(dir, branch);
      if (lease !== null && lease === remote) {
        const leased = await runGit(
          [
            'push',
            `--force-with-lease=${branchRef}:${lease}`,
            '--end-of-options',
            'origin',
            `${branchRef}:${branchRef}`,
          ],
          {
            cwd: dir,
            env: { ...env, GIT_TRACE2_EVENT: traceFile },
            timeoutMs: NET_TIMEOUT_MS,
          },
        );
        if (leased.code === 0) {
          await this.recordPublishedTip(dir, branch, local);
          return;
        }
        if (traceShowsHookRejection()) throw new GitPushHookError(attemptOutput(leased));
        throw attemptFailure(leased);
      }
      const synced = await rebaseBranchOntoPublishedTip(dir, branch, remote, {
        ...env,
        ...(await rebaseCommitterEnv(dir, branch, identity)),
      });
      if ('error' in synced) {
        throw new Error(
          `${RETRY_PARKED_MARK}: ${branch} cannot be reconciled with the published remote tip — the remote branch holds commits that conflict with this attempt's work. Reconcile ${branch} by hand, then retry the task.\n${rejection.message}\nrebase: ${synced.error}`,
        );
      }
      const retry = await attemptPush();
      if (retry.code !== 0) {
        if (traceShowsHookRejection()) throw new GitPushHookError(attemptOutput(retry));
        throw attemptFailure(retry);
      }
      await this.recordPublishedTip(dir, branch, synced.head);
      if (synced.head === remote) onAlreadyContained?.(synced.head, remote);
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  },

  async mergeNoEdit(dir: string, ref: string): Promise<string> {
    const r = await runGit(['merge', '--no-edit', '--end-of-options', ref], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code === 0) return r.stdout.trim();
    if (/conflict/i.test(r.stdout + r.stderr)) {
      await runGit(['merge', '--abort'], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
      throw new Error(`merge conflict against ${ref} (aborted; manual rerun required)`);
    }
    throw new Error(`git merge failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  },

  async countAhead(dir: string, defaultBranch: string): Promise<number> {
    const r = await runGit(['rev-list', '--count', `refs/remotes/origin/${defaultBranch}..HEAD`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return 0;
    const n = Number.parseInt(r.stdout.trim(), 10);
    return Number.isNaN(n) ? 0 : n;
  },

  async commitsAhead(dir: string, defaultBranch: string): Promise<string[]> {
    const output = await runGitOk(
      ['rev-list', '--reverse', `refs/remotes/origin/${defaultBranch}..HEAD`],
      { cwd: dir, timeoutMs: META_TIMEOUT_MS },
    );
    return output.split('\n').filter((line) => line !== '');
  },

  async branchesWithNewCommits(
    dir: string,
    baseCommit: string,
    sinceMs: number,
  ): Promise<string[]> {
    const r = await runGit(
      [
        'for-each-ref',
        'refs/heads',
        '--sort=-committerdate',
        '--format=%(refname:short)\t%(committerdate:unix)\t%(objectname)',
      ],
      { cwd: dir, timeoutMs: META_TIMEOUT_MS },
    );
    if (r.code !== 0) return [];
    const found: string[] = [];
    let revCalls = 0;
    for (const line of r.stdout.split('\n')) {
      if (revCalls >= BRANCH_SCAN_MAX_REVS) break;
      const [name, unix, sha] = line.split('\t');
      if (name === undefined || unix === undefined || sha === undefined) continue;
      const tipMs = Number.parseInt(unix, 10) * 1_000;
      if (Number.isNaN(tipMs)) continue;
      if (tipMs < sinceMs - BRANCH_SCAN_SKEW_MS) break;
      revCalls++;
      const c = await runGit(['rev-list', '--count', `${baseCommit}..${sha}`], {
        cwd: dir,
        timeoutMs: META_TIMEOUT_MS,
      });
      if (c.code !== 0) continue;
      const n = Number.parseInt(c.stdout.trim(), 10);
      if (!Number.isNaN(n) && n > 0) found.push(name);
    }
    return found;
  },

  async fetchBranch(dir: string, branch: string): Promise<boolean> {
    const r = await runGit(['fetch', '--no-tags', 'origin', '--end-of-options', branch], {
      cwd: dir,
      env: machineGitEnv(),
      timeoutMs: NET_TIMEOUT_MS,
    });
    return r.code === 0;
  },

  async isAncestor(dir: string, ancestor: string, ref: string): Promise<boolean> {
    return sharedIsAncestor(dir, ancestor, ref, {
      baseEnv: daemonBaseEnv(),
      timeoutMs: META_TIMEOUT_MS,
    });
  },

  async hasCommitsSince(dir: string, baseCommit: string, sinceMs: number): Promise<boolean> {
    const r = await runGit(['log', '--format=%ct', `${baseCommit}..HEAD`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return false;
    for (const line of r.stdout.split('\n')) {
      const secs = Number.parseInt(line.trim(), 10);
      if (!Number.isNaN(secs) && secs * 1_000 >= sinceMs - BRANCH_SCAN_SKEW_MS) return true;
    }
    return false;
  },

  async diffAgainstRemoteDefault(dir: string, defaultBranch: string): Promise<string> {
    const r = await runGit(['diff', `origin/${defaultBranch}...HEAD`], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return '';
    return r.stdout;
  },

  async commitTime(dir: string, commit: string): Promise<number | null> {
    const r = await runGit(['log', '-1', '--format=%ct', '--end-of-options', commit], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return null;
    const secs = Number.parseInt(r.stdout.trim(), 10);
    return Number.isNaN(secs) ? null : secs * 1000;
  },

  async commonGitDir(dir: string): Promise<string | null> {
    const r = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
  },

  async linkedWorktreePaths(repoDir: string): Promise<string[]> {
    const r = await runGit(['worktree', 'list', '--porcelain'], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return [];
    const repoResolved = existsSync(repoDir) ? realpathSync(repoDir) : repoDir;
    const paths: string[] = [];
    for (const line of r.stdout.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const wtPath = line.slice('worktree '.length).trim();
      if (!wtPath) continue;
      const resolved = existsSync(wtPath) ? realpathSync(wtPath) : wtPath;
      if (resolved === repoResolved) continue;
      paths.push(wtPath);
    }
    return paths;
  },

  async unpushedCommitCount(dir: string, ref = 'HEAD'): Promise<number> {
    if (ref === 'HEAD') {
      const head = await gitPrim.head(dir);
      if (head === null) return 0;
    }
    const remotes = await runGit(
      ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/'],
      { cwd: dir, timeoutMs: META_TIMEOUT_MS },
    );
    if (remotes.code !== 0) {
      throw new Error(gitFailureMessage('for-each-ref', remotes, META_TIMEOUT_MS));
    }
    let excludeArgs: string[];
    if (remotes.stdout.trim() !== '') {
      excludeArgs = ['--remotes'];
    } else {
      const baseRefs = await localBaseRefs(dir);
      if (baseRefs.length === 0) return 1;
      excludeArgs = baseRefs;
    }
    const r = await runGit(['rev-list', '--count', ref, '--not', ...excludeArgs], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) throw new Error(gitFailureMessage('rev-list', r, META_TIMEOUT_MS));
    const n = Number.parseInt(r.stdout.trim(), 10);
    if (Number.isNaN(n)) {
      throw new Error(`git rev-list returned non-numeric count: ${r.stdout.trim()}`);
    }
    return n;
  },

  async unmergedPatchCount(dir: string, ref = 'HEAD'): Promise<number | null> {
    if (ref === 'HEAD') {
      const head = await gitPrim.head(dir);
      if (head === null) return 0;
    }
    const upstream = await resolveRemoteDefaultRef(dir);
    if (upstream === null) return null;
    const r = await runGit(['cherry', upstream, ref], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (r.code !== 0) return null;
    let unmerged = 0;
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('+')) unmerged += 1;
    }
    return unmerged;
  },
};

async function resolveRemoteDefaultRef(dir: string): Promise<string | null> {
  const sym = await runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  const target = sym.stdout.trim();
  if (sym.code === 0 && target !== '') return target;
  for (const candidate of ['refs/remotes/origin/main', 'refs/remotes/origin/master']) {
    const check = await runGit(['rev-parse', '--verify', '--quiet', candidate], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (check.code === 0) return candidate;
  }
  return null;
}

async function localBaseRefs(dir: string): Promise<string[]> {
  const refs: string[] = [];
  const gitDirRes = await runGit(['rev-parse', '--path-format=absolute', '--git-dir'], {
    cwd: dir,
    timeoutMs: META_TIMEOUT_MS,
  });
  const commonDir = await gitPrim.commonGitDir(dir);
  const gitDir = gitDirRes.code === 0 ? gitDirRes.stdout.trim() : '';
  if (commonDir !== null && commonDir !== gitDir) {
    const baseHead = await runGit(['--git-dir', commonDir, 'rev-parse', '--verify', 'HEAD'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    const sha = baseHead.stdout.trim();
    if (baseHead.code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      refs.push(sha);
    }
  }
  for (const candidate of ['refs/heads/main', 'refs/heads/master']) {
    const resolved = await gitPrim.resolveRef(dir, candidate);
    if (resolved !== null) refs.push(resolved);
  }
  return refs;
}
