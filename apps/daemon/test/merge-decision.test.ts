import { expect, test } from 'vitest';
import { decideLocalMerge } from '../src/workspace/merge-decision.js';

const facts = {
  defaultBranch: 'main',
  currentBranch: 'main',
  worktreeClean: true,
};

test('a dirty checkout is the one hold', () => {
  expect(decideLocalMerge({ ...facts, worktreeClean: false })).toEqual({
    action: 'hold',
    reason: 'worktree-dirty',
  });
});

test('the default branch checked out fast-forwards the working tree', () => {
  expect(decideLocalMerge(facts)).toEqual({ action: 'fast-forward' });
});

test('another branch or a detached checkout only updates the ref', () => {
  expect(decideLocalMerge({ ...facts, currentBranch: 'user' })).toEqual({ action: 'update-ref' });
  expect(decideLocalMerge({ ...facts, currentBranch: null })).toEqual({ action: 'update-ref' });
});
