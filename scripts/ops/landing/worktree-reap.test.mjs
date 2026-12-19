import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateWorktreeCandidate, parseWorktreeList } from './worktree-reap.mjs';

test('parseWorktreeList parses porcelain blocks', () => {
  const parsed = parseWorktreeList(
    [
      'worktree /repo',
      'HEAD 111111',
      'branch refs/heads/main',
      '',
      'worktree /repo/.claude/worktrees/feat-x',
      'HEAD 222222',
      'branch refs/heads/feat/x',
      '',
    ].join('\n'),
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].path, '/repo/.claude/worktrees/feat-x');
  assert.equal(parsed[1].head, '222222');
});

test('evaluateWorktreeCandidate protects dirty, unmerged, active, and oar-cleanup', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-reap-test-'));
  try {
    const wtRoot = join(root, '.claude', 'worktrees');
    const cleanMerged = join(wtRoot, 'old-merged');
    const protectedWt = join(wtRoot, 'oar-cleanup');
    const activeWt = join(wtRoot, 'active-lane');
    mkdirSync(cleanMerged, { recursive: true });
    mkdirSync(protectedWt, { recursive: true });
    mkdirSync(activeWt, { recursive: true });

    const base = {
      repoRoot: root,
      worktreesRoot: wtRoot,
      cwds: [join(activeWt, 'apps', 'server')],
      checkClean: () => true,
      checkMerged: () => true,
    };

    assert.deepEqual(
      evaluateWorktreeCandidate({ ...base, entry: { path: protectedWt, head: 'abc' } }),
      { reap: false, reason: 'protected-name' },
    );
    assert.deepEqual(
      evaluateWorktreeCandidate({ ...base, entry: { path: activeWt, head: 'abc' } }),
      { reap: false, reason: 'active-process' },
    );
    assert.deepEqual(
      evaluateWorktreeCandidate({
        ...base,
        entry: { path: cleanMerged, head: 'abc' },
        checkClean: () => false,
      }),
      { reap: false, reason: 'dirty-worktree' },
    );
    assert.deepEqual(
      evaluateWorktreeCandidate({
        ...base,
        entry: { path: cleanMerged, head: 'abc' },
        checkMerged: () => false,
      }),
      { reap: false, reason: 'unmerged-commits' },
    );
    assert.deepEqual(
      evaluateWorktreeCandidate({ ...base, entry: { path: cleanMerged, head: 'abc' } }),
      { reap: true, reason: 'merged-clean-idle' },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
