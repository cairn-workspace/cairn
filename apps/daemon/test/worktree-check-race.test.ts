import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { isWorktreeDir } from '../src/workspace/paths.js';

const race = vi.hoisted(() => ({ removed: null as string | null }));

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return {
    ...fs,
    statSync: (path: string) => {
      const stat = fs.statSync(path);
      if (path === race.removed) fs.rmSync(path);
      return stat;
    },
  };
});

afterEach(() => {
  race.removed = null;
});

test('a workspace removed while it is being looked at does not fail the check', () => {
  const dir = makeTestTempDir('cairn-worktree-race-');
  const git = join(dir, '.git');
  writeFileSync(git, 'gitdir: ../missing\n');
  race.removed = git;
  expect(isWorktreeDir(dir)).toBe(false);
});

test('a checkout, a linked worktree and a plain folder are told apart', () => {
  const dir = makeTestTempDir('cairn-worktree-kinds-');
  expect(isWorktreeDir(dir)).toBe(false);
  mkdirSync(join(dir, 'main', '.git'), { recursive: true });
  expect(isWorktreeDir(join(dir, 'main'))).toBe(true);
  mkdirSync(join(dir, 'linked'));
  writeFileSync(join(dir, 'linked', '.git'), 'gitdir: ../main/.git\n');
  expect(isWorktreeDir(join(dir, 'linked'))).toBe(true);
  rmSync(join(dir, 'main'), { recursive: true });
  expect(isWorktreeDir(join(dir, 'linked'))).toBe(false);
});
