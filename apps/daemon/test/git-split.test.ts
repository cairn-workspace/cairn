import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import * as gitExec from '../src/git/exec.js';
import * as gitInspect from '../src/git/inspect.js';
import * as gitPublish from '../src/git/publish.js';
import * as gitWorktree from '../src/git/worktree.js';
import * as git from '../src/git.js';

const EXPECTED_MODULES = ['exec.ts', 'inspect.ts', 'worktree.ts', 'publish.ts'] as const;

describe('git responsibility split (#6222)', () => {
  test('keeps git.ts concise and split into focused modules', () => {
    const source = readFileSync(new URL('../src/git.ts', import.meta.url), 'utf8');
    const lineCount = source.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(120);
    for (const mod of EXPECTED_MODULES) {
      const url = new URL(`../src/git/${mod}`, import.meta.url);
      expect(existsSync(url)).toBe(true);
    }
  });

  test('preserves all public exports from git.ts', () => {
    expect(typeof git.runGit).toBe('function');
    expect(typeof git.runGitOk).toBe('function');
    expect(typeof git.gitFailureMessage).toBe('function');
    expect(typeof git.isTaskOwnedBranch).toBe('function');
    expect(typeof git.publishedBranchRef).toBe('function');
    expect(typeof git.landGitSquash).toBe('function');
    expect(typeof git.rebaseCommitterEnv).toBe('function');
    expect(typeof git.rebaseBranchOntoPublishedTip).toBe('function');
    expect(typeof git.PUBLISHED_BRANCH_REF_PREFIX).toBe('string');
    expect(typeof git.TASK_BRANCH_PREFIX).toBe('string');
    expect(typeof git.gitPrim.clone).toBe('function');
    expect(typeof git.gitPrim.fetch).toBe('function');
    expect(typeof git.gitPrim.dirtyPaths).toBe('function');
    expect(typeof git.gitPrim.commit).toBe('function');
    expect(typeof git.gitPrim.push).toBe('function');
    expect(typeof git.gitPrim.unpushedCommitCount).toBe('function');
  });

  test('exposes expected entrypoints across split modules', () => {
    expect(typeof gitExec.runGit).toBe('function');
    expect(typeof gitExec.runGitOk).toBe('function');
    expect(typeof gitExec.gitFailureMessage).toBe('function');
    expect(typeof gitInspect.gitInspectPrim.dirtyPaths).toBe('function');
    expect(typeof gitInspect.gitInspectPrim.diffAgainstRemoteDefault).toBe('function');
    expect(typeof gitWorktree.gitWorktreePrim.worktreeAdd).toBe('function');
    expect(typeof gitWorktree.gitWorktreePrim.clone).toBe('function');
    expect(typeof gitPublish.gitPublishPrim.commit).toBe('function');
    expect(typeof gitPublish.gitPublishPrim.push).toBe('function');
    expect(typeof gitPublish.landGitSquash).toBe('function');
  });
});
