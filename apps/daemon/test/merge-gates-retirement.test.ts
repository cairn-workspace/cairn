import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localMergeCommandSchema } from '@cairn/shared';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { commitEnv, runGitOk } from '../src/workspace/git/index.js';
import { landLocalMerge } from '../src/workspace/local-merge.js';

const identity = { name: 'merge-gates-test', email: 'merge@cairn.local' };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

async function fixture(file = 'file.txt') {
  const dir = makeTestTempDir('merge-gates-');
  roots.push(dir);
  const git = (args: string[]) => runGitOk(args, { cwd: dir, env: commitEnv(identity) });
  await git(['init', '-b', 'main']);
  writeFileSync(join(dir, file), 'base\n');
  writeFileSync(join(dir, 'other.txt'), 'other\n');
  await git(['add', file, 'other.txt']);
  await git(['commit', '-m', 'base']);
  const base = await git(['rev-parse', 'HEAD']);
  await git(['checkout', '-b', 'work']);
  writeFileSync(join(dir, file), 'delivered\n');
  await git(['commit', '-am', 'work']);
  const head = await git(['rev-parse', 'HEAD']);
  await git(['checkout', 'main']);
  const command = {
    projectId: 'project',
    buildId: 'build',
    defaultBranch: 'main',
    workBranch: 'work',
    judgedBase: base,
    judgedHead: head,
    message: 'Deliver the change',
    identity,
  };
  return { dir, git, base, head, command, file };
}

test('the command carries no patch digest or local checks', () => {
  const command = {
    projectId: 'project',
    buildId: 'build',
    defaultBranch: 'main',
    workBranch: 'work',
    judgedBase: 'a'.repeat(40),
    judgedHead: 'b'.repeat(40),
    message: 'Deliver the change',
    identity,
  };
  expect(localMergeCommandSchema.parse(command)).toEqual(command);
});

test('a moved default branch merges both sides without a re-judgment', async () => {
  const f = await fixture();
  await f.git(['commit', '--allow-empty', '-m', 'user commit']);
  writeFileSync(join(f.dir, 'other.txt'), 'user changed other\n');
  await f.git(['commit', '-am', 'user change']);
  const moved = await f.git(['rev-parse', 'HEAD']);
  const result = await landLocalMerge(f.dir, f.command);
  expect(result.outcome).toBe('merged');
  expect(readFileSync(join(f.dir, f.file), 'utf8')).toBe('delivered\n');
  expect(readFileSync(join(f.dir, 'other.txt'), 'utf8')).toBe('user changed other\n');
  const parents = (await f.git(['rev-list', '--parents', '-n', '1', 'main'])).split(' ').slice(1);
  expect(parents).toEqual([moved, f.head]);
});

test('a real conflict fails with the file name and leaves the default branch alone', async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, f.file), 'user changed the same file\n');
  await f.git(['commit', '-am', 'user change']);
  const before = await f.git(['rev-parse', 'HEAD']);
  const result = await landLocalMerge(f.dir, f.command);
  expect(result).toMatchObject({ outcome: 'failed' });
  expect('reason' in result ? result.reason : '').toContain(`有冲突：${f.file}`);
  expect(await f.git(['rev-parse', 'main'])).toBe(before);
});

test('an uncommitted checkout holds and names the dirty checkout', async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, f.file), 'user edits\n');
  expect(await landLocalMerge(f.dir, f.command)).toEqual({
    outcome: 'held',
    reason: 'worktree-dirty',
  });
  expect(await f.git(['rev-parse', 'main'])).toBe(f.base);
  expect(readFileSync(join(f.dir, f.file), 'utf8')).toBe('user edits\n');
});
