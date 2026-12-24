import { existsSync, realpathSync } from 'node:fs';
import { isAncestor as sharedIsAncestor } from '@cairn/shared/git';
import {
  BRANCH_SCAN_MAX_REVS,
  BRANCH_SCAN_SKEW_MS,
  daemonBaseEnv,
  gitFailureMessage,
  isTaskOwnedBranch,
  META_TIMEOUT_MS,
  PATHSPEC_CHUNK,
  publishedBranchRef,
  runGit,
  runGitOk,
} from './exec.js';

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
  const commonDir = await gitInspectPrim.commonGitDir(dir);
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
    const resolved = await gitInspectPrim.resolveRef(dir, candidate);
    if (resolved !== null) refs.push(resolved);
  }
  return refs;
}

export const gitInspectPrim = {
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
    const name = (await gitInspectPrim.remoteHeadRef(repoDir))?.replace(
      /^refs\/remotes\/origin\//,
      '',
    );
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

  async hasLocalBranch(repoDir: string, branch: string): Promise<boolean> {
    const r = await runGit(['rev-parse', '--verify', `refs/heads/${branch}`], {
      cwd: repoDir,
      timeoutMs: META_TIMEOUT_MS,
    });
    return r.code === 0;
  },

  async countRemoteAhead(repoDir: string, branch: string): Promise<number> {
    const local = await gitInspectPrim.hasLocalBranch(repoDir, branch);
    const range = local ? `refs/heads/${branch}..refs/remotes/origin/${branch}` : '';
    const args = local
      ? ['rev-list', '--count', range]
      : ['rev-list', '--count', `refs/remotes/origin/${branch}`];
    const r = await runGit(args, { cwd: repoDir, timeoutMs: META_TIMEOUT_MS });
    if (r.code !== 0) return 0;
    const n = Number.parseInt(r.stdout.trim(), 10);
    return Number.isNaN(n) ? 0 : n;
  },

  async readPublishedTip(
    dir: string,
    branch: string,
    expectedBranch?: string,
  ): Promise<string | null> {
    if (!isTaskOwnedBranch(branch, expectedBranch)) return null;
    return gitInspectPrim.resolveRef(dir, publishedBranchRef(branch));
  },

  async isPublishedBranchStale(
    repoDir: string,
    branch: string,
    remoteTip: string,
    defaultBranch: string,
    expectedBranch?: string,
  ): Promise<boolean> {
    const branchRef = `refs/heads/${branch}`;
    const [localTip, publishedLease] = await Promise.all([
      gitInspectPrim.resolveRef(repoDir, branchRef),
      gitInspectPrim.readPublishedTip(repoDir, branch, expectedBranch),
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

  async localWorkAlreadyLanded(
    repoDir: string,
    localTip: string,
    baseRef: string,
  ): Promise<boolean> {
    const baseTip = await gitInspectPrim.resolveRef(repoDir, baseRef);
    if (baseTip === null || localTip === baseTip) return false;
    if (await gitInspectPrim.isAncestor(repoDir, localTip, baseRef)) return true;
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

  async currentBranch(dir: string): Promise<string | null> {
    const r = await runGit(['branch', '--show-current'], { cwd: dir, timeoutMs: META_TIMEOUT_MS });
    return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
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

  async diffHead(dir: string, timeoutMs = META_TIMEOUT_MS): Promise<string | null> {
    const r = await runGit(['diff', 'HEAD'], { cwd: dir, timeoutMs });
    return r.code === 0 ? r.stdout : null;
  },

  async hasRefsUnderPrefix(
    repoDir: string,
    prefix: string,
    timeoutMs = META_TIMEOUT_MS,
  ): Promise<boolean> {
    return (
      (await runGitOk(['for-each-ref', '--count=1', '--format=%(refname)', `${prefix}/`], {
        cwd: repoDir,
        timeoutMs,
      })) !== ''
    );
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
      const head = await gitInspectPrim.head(dir);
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
      const head = await gitInspectPrim.head(dir);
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
