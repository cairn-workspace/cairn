import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BoundGitCredentials } from '@cairn/shared';
import { gitCredentialEnv, machineGitEnv, removeWorktree } from '@cairn/shared/git';
import { repositoryCacheRefPrefix } from '@cairn/shared/repo-cache';
import {
  CHECKOUT_TIMEOUT_MS,
  daemonBaseEnv,
  isLink,
  isTaskOwnedBranch,
  META_TIMEOUT_MS,
  NET_TIMEOUT_MS,
  PATHSPEC_CHUNK,
  publishedBranchRef,
  runGit,
  runGitOk,
} from './exec.js';
import { gitInspectPrim } from './inspect.js';

type WorktreeDispatch = Pick<typeof gitInspectPrim, 'originConfigUrl' | 'remoteHeadRef'> & {
  clone: typeof gitWorktreePrim.clone;
  remoteSetHeadAuto: typeof gitWorktreePrim.remoteSetHeadAuto;
};

let worktreeDispatch: WorktreeDispatch | null = null;

export function bindGitWorktreeDispatch(target: WorktreeDispatch): void {
  worktreeDispatch = target;
}

export function worktreeAddBranchArgs(
  branch: string,
  dir: string,
  base: string,
): readonly string[] {
  return ['worktree', 'add', '-b', branch, dir, base];
}

export function worktreeRemoveForceArgs(dir: string): readonly string[] {
  return ['worktree', 'remove', '--force', dir];
}

export const gitWorktreePrim = {
  async clone(
    url: string,
    dir: string,
    cred: BoundGitCredentials | null,
    options: { bare?: boolean; partial?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    const env = cred ? gitCredentialEnv(cred) : machineGitEnv();
    const signalOpt = options.signal !== undefined ? { signal: options.signal } : {};
    const parentDir = dirname(dir);
    mkdirSync(parentDir, { recursive: true });
    if (!options.bare) {
      await runGitOk(['clone', '--end-of-options', url, dir], {
        cwd: parentDir,
        env,
        timeoutMs: NET_TIMEOUT_MS,
        ...signalOpt,
      });
      return;
    }
    const usePartial = options.partial ?? /^https?:\/\/|^ssh:\/\/|^git@/i.test(url);
    if (usePartial) {
      const partialRes = await runGit(
        ['clone', '--bare', '--filter=blob:none', '--end-of-options', url, dir],
        { cwd: parentDir, env, timeoutMs: NET_TIMEOUT_MS, ...signalOpt },
      );
      if (partialRes.code === 0) {
        await runGit(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
          cwd: dir,
          timeoutMs: META_TIMEOUT_MS,
          ...signalOpt,
        });
        return;
      }
      rmSync(dir, { recursive: true, force: true });
    }
    await runGitOk(['clone', '--bare', '--end-of-options', url, dir], {
      cwd: parentDir,
      env,
      timeoutMs: NET_TIMEOUT_MS,
      ...signalOpt,
    });
    await runGit(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
      ...signalOpt,
    });
  },

  async cloneBare(
    url: string,
    dir: string,
    cred: BoundGitCredentials | null,
    options: { partial?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    await (worktreeDispatch ?? gitWorktreePrim).clone(url, dir, cred, { bare: true, ...options });
  },

  async fetch(
    repoDir: string,
    cred: BoundGitCredentials | null,
    options: { origin?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const signalOpt = options.signal !== undefined ? { signal: options.signal } : {};
    const origin =
      options.origin ?? (await (worktreeDispatch ?? gitInspectPrim).originConfigUrl(repoDir));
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
        ...signalOpt,
      },
    );
    if ((await (worktreeDispatch ?? gitInspectPrim).remoteHeadRef(repoDir)) !== null) return;
    const fetched = await runGit(
      ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/origin/'],
      { cwd: repoDir, timeoutMs: META_TIMEOUT_MS, ...signalOpt },
    );
    if (fetched.code !== 0 || fetched.stdout.trim() === '') return;
    if ((await (worktreeDispatch ?? gitInspectPrim).originConfigUrl(repoDir)) !== origin) return;
    await (worktreeDispatch ?? gitWorktreePrim).remoteSetHeadAuto(repoDir, cred, options.signal);
    if ((await (worktreeDispatch ?? gitInspectPrim).remoteHeadRef(repoDir)) === null) {
      throw new Error(`git fetch left ${origin} without a resolvable default branch`);
    }
  },

  async setRemoteUrl(repoDir: string, url: string): Promise<void> {
    await runGitOk(['remote', 'set-url', 'origin', '--', url], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
  },

  async remoteSetHeadAuto(
    repoDir: string,
    cred: BoundGitCredentials | null,
    signal?: AbortSignal,
  ): Promise<void> {
    await runGitOk(['remote', 'set-head', 'origin', '--auto'], {
      cwd: repoDir,
      env: cred ? gitCredentialEnv(cred) : machineGitEnv(),
      timeoutMs: NET_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
  },

  async recordPublishedTip(
    dir: string,
    branch: string,
    sha: string,
    expectedBranch?: string,
  ): Promise<void> {
    if (!isTaskOwnedBranch(branch, expectedBranch)) return;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return;
    const ref = publishedBranchRef(branch);
    const valid = await runGit(['check-ref-format', ref], {
      cwd: dir,
      timeoutMs: META_TIMEOUT_MS,
    });
    if (valid.code !== 0) return;
    await runGitOk(['update-ref', ref, sha], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
  },

  async worktreeAdd(
    repoDir: string,
    branch: string,
    dir: string,
    base: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    const args =
      base !== null
        ? [...worktreeAddBranchArgs(branch, dir, base)]
        : ['worktree', 'add', dir, branch];
    await runGitOk(args, {
      cwd: repoDir,
      timeoutMs: CHECKOUT_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    });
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

  async checkoutResetBranch(dir: string, branch: string, ref: string): Promise<boolean> {
    const r = await runGit(['checkout', '-B', branch, ref], {
      cwd: dir,
      timeoutMs: CHECKOUT_TIMEOUT_MS,
    });
    return r.code === 0;
  },

  async exportTree(repoDir: string, ref: string, dir: string, signal?: AbortSignal): Promise<void> {
    const indexFile = join(dir, '.cairn-export-index');
    const env = { GIT_INDEX_FILE: indexFile };
    const signalOpt = signal !== undefined ? { signal } : {};
    try {
      await runGitOk(['read-tree', '--end-of-options', ref], {
        cwd: repoDir,
        env,
        timeoutMs: META_TIMEOUT_MS,
        ...signalOpt,
      });
      await runGitOk(['--work-tree', dir, 'checkout-index', '--all', '--force'], {
        cwd: repoDir,
        env,
        timeoutMs: CHECKOUT_TIMEOUT_MS,
        ...signalOpt,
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

  async addPaths(dir: string, paths: readonly string[]): Promise<void> {
    const indexed = await gitInspectPrim.indexEntries(dir, paths);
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

  async unstagePath(dir: string, path: string): Promise<void> {
    await gitWorktreePrim.unstagePaths(dir, [path]);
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

  async fetchBranch(dir: string, branch: string): Promise<boolean> {
    const r = await runGit(['fetch', '--no-tags', 'origin', '--end-of-options', branch], {
      cwd: dir,
      env: machineGitEnv(),
      timeoutMs: NET_TIMEOUT_MS,
    });
    return r.code === 0;
  },
};
