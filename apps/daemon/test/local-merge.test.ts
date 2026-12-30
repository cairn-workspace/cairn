import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { commitEnv, runGitOk } from '../src/workspace/git/index.js';
import { landLocalMerge } from '../src/workspace/local-merge.js';

const identity = { name: 'local-merge-test', email: 'merge@cairn.local' };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

async function fixture() {
  const dir = makeTestTempDir('local-merge-');
  roots.push(dir);
  const git = (args: string[]) => runGitOk(args, { cwd: dir, env: commitEnv(identity) });
  await git(['init', '-b', 'main']);
  writeFileSync(join(dir, 'file.txt'), 'base\n');
  await git(['add', 'file.txt']);
  await git(['commit', '-m', 'base']);
  const base = await git(['rev-parse', 'HEAD']);
  await git(['checkout', '-b', 'work']);
  writeFileSync(join(dir, 'file.txt'), 'candidate\n');
  await git(['commit', '-am', 'first']);
  const head = await git(['rev-parse', 'HEAD']);
  await git(['checkout', 'main']);
  const command = {
    projectId: 'project',
    buildId: 'build',
    defaultBranch: 'main',
    workBranch: 'work',
    judgedBase: base,
    judgedHead: head,
    message: 'Deliver candidate',
    identity,
  };
  return { dir, git, base, head, command };
}

test('clean default checkout advances by exactly one squash commit', async () => {
  const f = await fixture();
  const result = await landLocalMerge(f.dir, f.command);
  expect(result.outcome).toBe('merged');
  expect(await f.git(['rev-list', '--count', `${f.base}..main`])).toBe('1');
  expect(await f.git(['rev-parse', 'main^'])).toBe(f.base);
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('candidate\n');
  expect(await f.git(['status', '--porcelain'])).toBe('');
  expect(await f.git(['log', '-1', '--format=%B'])).toBe(f.command.message);
  expect(await landLocalMerge(f.dir, f.command)).toEqual(result);
});

test('another clean branch keeps its branch, index and files unchanged', async () => {
  const f = await fixture();
  await f.git(['checkout', '-b', 'user']);
  const index = readFileSync(join(f.dir, '.git', 'index'));
  expect((await landLocalMerge(f.dir, f.command)).outcome).toBe('merged');
  expect(await f.git(['branch', '--show-current'])).toBe('user');
  expect(await f.git(['rev-parse', 'HEAD'])).toBe(f.base);
  expect(readFileSync(join(f.dir, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('base\n');
});

test('dirty checkout holds without changing files or index', async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, 'file.txt'), 'user edits\n');
  const index = readFileSync(join(f.dir, '.git', 'index'));
  expect(await landLocalMerge(f.dir, f.command)).toEqual({
    outcome: 'held',
    reason: 'worktree-dirty',
  });
  expect(await f.git(['rev-parse', 'main'])).toBe(f.base);
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('user edits\n');
  expect(readFileSync(join(f.dir, '.git', 'index'))).toEqual(index);
});

test('interrupted result recording is recovered without a second squash commit', async () => {
  const f = await fixture();
  const result = await landLocalMerge(f.dir, f.command);
  await f.git(['update-ref', '-d', 'refs/cairn/local-merges/build']);
  expect(await landLocalMerge(f.dir, f.command)).toEqual(result);
  expect(await f.git(['rev-list', '--count', `${f.base}..main`])).toBe('1');
});

test('advancing main on another file creates a clean merge commit and removes the temp worktree', async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, 'other.txt'), 'main change\n');
  await f.git(['add', 'other.txt']);
  await f.git(['commit', '-m', 'main advances']);
  const movedMain = await f.git(['rev-parse', 'main']);

  const result = await landLocalMerge(f.dir, f.command);
  expect(result.outcome).toBe('merged');
  if (result.outcome !== 'merged') throw new Error('expected merged');
  expect(result.commit).not.toBe(movedMain);
  expect(await f.git(['rev-parse', 'main'])).toBe(result.commit);
  expect(await f.git(['rev-list', '--parents', '-n', '1', 'main'])).toBe(
    `${result.commit} ${movedMain} ${f.head}`,
  );
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('candidate\n');
  expect(readFileSync(join(f.dir, 'other.txt'), 'utf8')).toBe('main change\n');
  const worktrees = (await f.git(['worktree', 'list', '--porcelain']))
    .split('\n')
    .filter((line) => line.startsWith('worktree '));
  expect(worktrees).toHaveLength(1);
});

test('conflicting advance on main reports the conflicting file and cleans up the temp worktree', async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, 'file.txt'), 'conflicting main change\n');
  await f.git(['commit', '-am', 'main conflict']);
  const movedMain = await f.git(['rev-parse', 'main']);

  expect(await landLocalMerge(f.dir, f.command)).toEqual({
    outcome: 'failed',
    reason: '有冲突：file.txt',
  });
  expect(await f.git(['rev-parse', 'main'])).toBe(movedMain);
  const worktrees = (await f.git(['worktree', 'list', '--porcelain']))
    .split('\n')
    .filter((line) => line.startsWith('worktree '));
  expect(worktrees).toHaveLength(1);
});

test('judgedHead already an ancestor of main returns current main without an extra commit', async () => {
  const f = await fixture();
  await f.git(['merge', '--no-ff', 'work', '-m', 'manual merge']);
  writeFileSync(join(f.dir, 'after.txt'), 'follow-up\n');
  await f.git(['add', 'after.txt']);
  await f.git(['commit', '-m', 'follow-up']);
  const currentMain = await f.git(['rev-parse', 'main']);

  expect(await landLocalMerge(f.dir, f.command)).toEqual({
    outcome: 'merged',
    commit: currentMain,
  });
  expect(await f.git(['rev-parse', 'main'])).toBe(currentMain);
});

test('prior receipt ref returns the original landed commit even after main advances further', async () => {
  const f = await fixture();
  const first = await landLocalMerge(f.dir, f.command);
  expect(first.outcome).toBe('merged');
  if (first.outcome !== 'merged') throw new Error('expected merged');

  writeFileSync(join(f.dir, 'later.txt'), 'later\n');
  await f.git(['add', 'later.txt']);
  await f.git(['commit', '-m', 'later commit']);
  const laterMain = await f.git(['rev-parse', 'main']);

  expect(await landLocalMerge(f.dir, f.command)).toEqual(first);
  expect(await f.git(['rev-parse', 'main'])).toBe(laterMain);
});

test('stale receipt ref not reachable from main is ignored and re-lands cleanly', async () => {
  const f = await fixture();
  const first = await landLocalMerge(f.dir, f.command);
  expect(first.outcome).toBe('merged');
  await f.git(['reset', '--hard', f.base]);

  const retried = await landLocalMerge(f.dir, f.command);
  expect(retried.outcome).toBe('merged');
  expect(readFileSync(join(f.dir, 'file.txt'), 'utf8')).toBe('candidate\n');
});

test('concurrent landLocalMerge calls on the same repo execute strictly serially against latest HEAD', async () => {
  const f = await fixture();
  const commands = [];
  for (let i = 1; i <= 4; i += 1) {
    const branch = `work-${i}`;
    await f.git(['checkout', '-b', branch, f.base]);
    writeFileSync(join(f.dir, `part-${i}.txt`), `content-${i}\n`);
    await f.git(['add', `part-${i}.txt`]);
    await f.git(['commit', '-m', `feat: part ${i}`]);
    const head = await f.git(['rev-parse', branch]);
    commands.push({
      projectId: 'proj-concurrent',
      buildId: `build-${i}`,
      defaultBranch: 'main',
      workBranch: branch,
      judgedBase: f.base,
      judgedHead: head,
      message: `land part ${i}`,
      identity,
    });
  }
  await f.git(['checkout', 'main']);

  const results = await Promise.all(commands.map((cmd) => landLocalMerge(f.dir, cmd)));
  for (const res of results) {
    expect(res.outcome).toBe('merged');
  }
  for (let i = 1; i <= 4; i += 1) {
    expect(readFileSync(join(f.dir, `part-${i}.txt`), 'utf8')).toBe(`content-${i}\n`);
  }
});
