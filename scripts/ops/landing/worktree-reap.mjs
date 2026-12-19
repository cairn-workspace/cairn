#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROTECTED_WORKTREES = new Set(['oar-cleanup']);

export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep));
}

export function activeProcessCwds() {
  if (process.platform === 'linux' && existsSync('/proc')) {
    const cwds = [];
    let entries;
    try {
      entries = readdirSync('/proc');
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        cwds.push(readlinkSync(`/proc/${entry}/cwd`));
      } catch {
        // Process exited or permission denied
      }
    }
    return cwds;
  }
  try {
    const out = execFileSync('lsof', ['-n', '-Fpn', '-d', 'cwd'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .filter((line) => line.startsWith('n'))
      .map((line) => line.slice(1));
  } catch {
    return [];
  }
}

export function resolveMainRepoRoot(cwd = process.cwd()) {
  const commonDir = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim();
  return resolve(cwd, commonDir, '..');
}

export function parseWorktreeList(porcelain) {
  const items = [];
  let current = null;
  for (const raw of porcelain.split('\n')) {
    const line = raw.trimEnd();
    if (line === '') {
      if (current !== null) items.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: null, branch: null };
    } else if (current !== null && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length);
    } else if (current !== null && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
    }
  }
  if (current !== null) items.push(current);
  return items;
}

function isCleanWorktree(dir) {
  try {
    const out = execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() === '';
  } catch {
    return false;
  }
}

function isMergedIntoAny(repoRoot, commitSha, targetRefs) {
  if (!commitSha) return false;
  for (const ref of targetRefs) {
    try {
      execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', commitSha, ref], {
        stdio: 'ignore',
      });
      return true;
    } catch {
      // Not an ancestor of this ref or ref does not exist
    }
  }
  return false;
}

export function evaluateWorktreeCandidate({
  entry,
  repoRoot,
  worktreesRoot,
  cwds,
  protectedNames = PROTECTED_WORKTREES,
  targetRefs = ['origin/main', 'chore/oar-vnext-cleanup'],
  checkClean = isCleanWorktree,
  checkMerged = (sha) => isMergedIntoAny(repoRoot, sha, targetRefs),
}) {
  const resolved = resolve(entry.path);
  if (resolved === resolve(repoRoot)) {
    return { reap: false, reason: 'main-checkout' };
  }
  if (!isInside(resolve(worktreesRoot), resolved)) {
    return { reap: false, reason: 'outside-worktrees-root' };
  }
  const name = basename(resolved);
  if (protectedNames.has(name)) {
    return { reap: false, reason: 'protected-name' };
  }
  if (cwds.some((cwd) => isInside(resolved, cwd))) {
    return { reap: false, reason: 'active-process' };
  }
  if (!existsSync(resolved)) {
    return { reap: false, reason: 'missing-dir-prune-only' };
  }
  if (!checkClean(resolved)) {
    return { reap: false, reason: 'dirty-worktree' };
  }
  if (!checkMerged(entry.head)) {
    return { reap: false, reason: 'unmerged-commits' };
  }
  return { reap: true, reason: 'merged-clean-idle' };
}

export function reapWorktrees({
  repoRoot = resolveMainRepoRoot(),
  apply = false,
  targetRefs = ['origin/main', 'chore/oar-vnext-cleanup'],
} = {}) {
  const worktreesRoot = join(repoRoot, '.claude', 'worktrees');
  const porcelain = execFileSync('git', ['-C', repoRoot, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
  });
  const entries = parseWorktreeList(porcelain);
  const cwds = activeProcessCwds();

  const reaped = [];
  const skipped = [];

  for (const entry of entries) {
    const verdict = evaluateWorktreeCandidate({
      entry,
      repoRoot,
      worktreesRoot,
      cwds,
      targetRefs,
    });
    if (!verdict.reap) {
      skipped.push({ path: entry.path, reason: verdict.reason });
      continue;
    }
    if (apply) {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', entry.path], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    reaped.push({ path: entry.path, head: entry.head, branch: entry.branch });
  }

  if (apply) {
    execFileSync('git', ['-C', repoRoot, 'worktree', 'prune'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  return { apply, reaped, skipped };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const result = reapWorktrees({ apply });
  console.log(
    JSON.stringify(
      {
        mode: apply ? 'apply' : 'dry-run',
        reapedCount: result.reaped.length,
        skippedCount: result.skipped.length,
        reaped: result.reaped.map((r) => basename(r.path)),
        skipped: result.skipped.map((s) => ({ name: basename(s.path), reason: s.reason })),
      },
      null,
      2,
    ),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
