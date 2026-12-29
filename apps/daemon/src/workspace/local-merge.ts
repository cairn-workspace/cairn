import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CLIENT_ERROR_CODES,
  type LocalMergeCommand,
  type LocalMergeResult,
  localMergeRef,
} from '@cairn/shared';
import { commitEnv, gitPrim, landGitSquash, runGit, runGitOk } from './git/index.js';
import { decideLocalMerge } from './merge-decision.js';

async function worktreeClean(dir: string): Promise<boolean> {
  return (
    (await runGitOk(['status', '--porcelain', '--untracked-files=all'], {
      cwd: dir,
      env: { GIT_OPTIONAL_LOCKS: '0' },
    })) === ''
  );
}

async function squashCommit(
  dir: string,
  command: LocalMergeCommand,
  base: string,
): Promise<string> {
  const tree = await runGitOk(['rev-parse', `${command.judgedHead}^{tree}`], { cwd: dir });
  const date = await runGitOk(['show', '-s', '--format=%cI', command.judgedHead], { cwd: dir });
  return runGitOk(['commit-tree', tree, '-p', base, '-m', command.message], {
    cwd: dir,
    env: { ...commitEnv(command.identity), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

async function mergeCommit(
  dir: string,
  command: LocalMergeCommand,
  base: string,
): Promise<{ commit: string } | { reason: string }> {
  if (
    (await runGit(['merge-base', '--is-ancestor', command.judgedHead, base], { cwd: dir })).code ===
    0
  )
    return { commit: base };
  const temp = mkdtempSync(join(tmpdir(), 'cairn-local-merge-'));
  const candidate = join(temp, 'candidate');
  let added = false;
  try {
    await gitPrim.worktreeAddDetached(dir, candidate, base);
    added = true;
    const merged = await runGit(['merge', '--no-ff', '--no-commit', command.judgedHead], {
      cwd: candidate,
      env: commitEnv(command.identity),
    });
    if (merged.code !== 0) {
      const unmerged = await runGit(['diff', '--name-only', '--diff-filter=U'], {
        cwd: candidate,
      });
      const files = unmerged.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      if (files.length > 0) return { reason: `有冲突：${files.join('、')}` };
      return { reason: merged.stderr.trim().split('\n')[0] ?? '合并失败' };
    }
    const tree = await runGitOk(['write-tree'], { cwd: candidate });
    const commit = await runGitOk(
      ['commit-tree', tree, '-p', base, '-p', command.judgedHead, '-m', command.message],
      { cwd: dir, env: commitEnv(command.identity) },
    );
    return { commit };
  } finally {
    if (added) await gitPrim.worktreeRemoveForce(dir, candidate);
    rmSync(temp, { recursive: true, force: true });
  }
}

const repoMergeChains = new Map<string, Promise<void>>();

function canonicalRepoKey(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

async function withRepoMergeQueue<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const key = canonicalRepoKey(dir);
  const previous = repoMergeChains.get(key) ?? Promise.resolve();
  let release = () => {};
  const next = new Promise<void>((res) => {
    release = res;
  });
  const tail = previous.then(() => next);
  repoMergeChains.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (repoMergeChains.get(key) === tail) {
      repoMergeChains.delete(key);
    }
  }
}

export function landLocalMerge(
  dir: string,
  command: LocalMergeCommand,
  shouldStop: () => boolean = () => false,
): Promise<LocalMergeResult> {
  return withRepoMergeQueue(dir, () => executeLandLocalMerge(dir, command, shouldStop));
}

async function executeLandLocalMerge(
  dir: string,
  command: LocalMergeCommand,
  shouldStop: () => boolean = () => false,
): Promise<LocalMergeResult> {
  for (const sha of [command.judgedBase, command.judgedHead]) {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid judged commit');
  }
  await runGitOk(['check-ref-format', `refs/heads/${command.defaultBranch}`], { cwd: dir });
  const ref = `refs/heads/${command.defaultBranch}`;
  const receipt = localMergeRef(command.buildId);
  await runGitOk(['check-ref-format', receipt], { cwd: dir });
  await runGitOk(['check-ref-format', `refs/heads/${command.workBranch}`], { cwd: dir });

  const prior = await runGit(['rev-parse', '--verify', receipt], { cwd: dir });
  if (prior.code === 0) {
    const landedBefore = prior.stdout.trim();
    if ((await runGit(['merge-base', '--is-ancestor', landedBefore, ref], { cwd: dir })).code === 0)
      return { outcome: 'merged', commit: landedBefore };
  }
  const deliveredTree = await runGitOk(['rev-parse', `${command.judgedHead}^{tree}`], { cwd: dir });
  const landedDetails = await runGitOk(['show', '-s', '--format=%T%n%P%n%B', ref], { cwd: dir });
  if (landedDetails === `${deliveredTree}\n${command.judgedBase}\n${command.message.trim()}`)
    return { outcome: 'merged', commit: await runGitOk(['rev-parse', ref], { cwd: dir }) };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (shouldStop()) return { outcome: 'held', reason: 'stopped' };
    const initial = decideLocalMerge({
      defaultBranch: command.defaultBranch,
      currentBranch: await gitPrim.currentBranch(dir),
      worktreeClean: await worktreeClean(dir),
    });
    if (initial.action === 'hold') return { outcome: 'held', reason: initial.reason };
    const base = await runGitOk(['rev-parse', ref], { cwd: dir });
    if (base === command.judgedHead) return { outcome: 'merged', commit: base };
    const built =
      base === command.judgedBase
        ? { commit: await squashCommit(dir, command, base) }
        : await mergeCommit(dir, command, base);
    if (!('commit' in built)) return { outcome: 'failed', reason: built.reason };
    if (shouldStop()) return { outcome: 'held', reason: 'stopped' };
    const decision = decideLocalMerge({
      defaultBranch: command.defaultBranch,
      currentBranch: await gitPrim.currentBranch(dir),
      worktreeClean: await worktreeClean(dir),
    });
    if (decision.action === 'hold') return { outcome: 'held', reason: decision.reason };
    const landed = await landGitSquash({
      dir,
      branch: command.defaultBranch,
      currentBranch:
        decision.action === 'fast-forward'
          ? command.defaultBranch
          : ((await gitPrim.currentBranch(dir)) ?? ''),
      base,
      commit: built.commit,
      receipt,
    });
    if (landed === 'dirty') return { outcome: 'held', reason: CLIENT_ERROR_CODES.worktreeDirty };
    if (landed === 'landed') return { outcome: 'merged', commit: built.commit };
  }
  return { outcome: 'failed', reason: '默认分支在合并时更新，请重试' };
}
