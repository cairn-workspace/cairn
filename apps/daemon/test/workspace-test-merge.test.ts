import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { commitEnv, runGitOk } from '../src/git.js';
import { testMergeWorkspace } from '../src/workspace-test-merge.js';

const identity = { name: 'test-merge', email: 'test-merge@cairn.local' };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

async function fixture() {
  const root = makeTestTempDir('test-merge-');
  roots.push(root);
  const main = join(root, 'main');
  const task = join(root, 'task');
  const git = (cwd: string, args: string[]) => runGitOk(args, { cwd, env: commitEnv(identity) });
  await runGitOk(['init', '-b', 'main', main]);
  writeFileSync(join(main, 'page.tsx'), 'header\nbody\nfooter\n');
  writeFileSync(join(main, 'notes.md'), 'notes\n');
  await git(main, ['add', '-A']);
  await git(main, ['commit', '-m', 'base']);
  await runGitOk(['clone', main, task]);
  await git(task, ['checkout', '-b', 'cairn/task-1']);
  writeFileSync(join(task, 'page.tsx'), 'header\nbody with a count box\nfooter\n');
  await git(task, ['commit', '-am', 'add the count box']);
  const advanceMain = async (body: string, subject: string) => {
    writeFileSync(join(main, 'page.tsx'), body);
    writeFileSync(join(main, 'notes.md'), `${subject}\n`);
    await git(main, ['commit', '-am', subject]);
    return git(main, ['rev-parse', 'HEAD']);
  };
  return { main, task, git, advanceMain };
}

describe('testing a task branch against the latest main', () => {
  test('a main that changed other files merges clean and names the main it was tested against', async () => {
    const { task, advanceMain } = await fixture();
    const baseSha = await advanceMain('header\nbody\nfooter\n', 'update the notes');
    expect(await testMergeWorkspace(task, 'main', { kind: 'origin' })).toEqual({
      status: 'clean',
      baseSha,
    });
  });

  test('a main that redid the same lines reports the conflicting files, what main changed, and touches nothing', async () => {
    const { task, git, advanceMain } = await fixture();
    const before = {
      head: await git(task, ['rev-parse', 'HEAD']),
      status: await git(task, ['status', '--porcelain', '--untracked-files=all']),
      page: readFileSync(join(task, 'page.tsx'), 'utf8'),
    };
    const baseSha = await advanceMain('header\nredesigned body\nfooter\n', 'redesign the page');

    expect(await testMergeWorkspace(task, 'main', { kind: 'origin' })).toEqual({
      status: 'conflict',
      baseSha,
      files: ['page.tsx'],
      mainFiles: ['notes.md', 'page.tsx'],
      mainCommits: ['redesign the page'],
    });
    expect({
      head: await git(task, ['rev-parse', 'HEAD']),
      status: await git(task, ['status', '--porcelain', '--untracked-files=all']),
      page: readFileSync(join(task, 'page.tsx'), 'utf8'),
    }).toEqual(before);
  });

  test("a local project is tested against the owner's checkout, not the clone's origin", async () => {
    const { main, task, git, advanceMain } = await fixture();
    await git(task, ['remote', 'set-url', 'origin', join(main, 'missing')]);
    const baseSha = await advanceMain('header\nredesigned body\nfooter\n', 'redesign the page');
    const result = await testMergeWorkspace(task, 'main', { kind: 'local', path: main });
    expect(result).toMatchObject({ status: 'conflict', baseSha, files: ['page.tsx'] });
    expect((await testMergeWorkspace(task, 'main', { kind: 'origin' })).status).toBe('unavailable');
  });

  test('a branch whose commits are already in main is reported as contained', async () => {
    const { main, task, git } = await fixture();
    await git(main, ['fetch', task, 'cairn/task-1']);
    await git(main, ['merge', '--ff-only', 'FETCH_HEAD']);
    const baseSha = await git(main, ['rev-parse', 'HEAD']);
    expect(await testMergeWorkspace(task, 'main', { kind: 'origin' })).toEqual({
      status: 'contained',
      baseSha,
    });
  });

  test('a branch whose changes were squash-merged into main is reported as contained', async () => {
    const { main, task, git } = await fixture();
    writeFileSync(join(main, 'page.tsx'), 'header\nbody with a count box\nfooter\n');
    await git(main, ['commit', '-am', 'squash: add the count box (#8086)']);
    writeFileSync(join(main, 'notes.md'), 'later main commit\n');
    await git(main, ['commit', '-am', 'later unrelated commit']);
    const baseSha = await git(main, ['rev-parse', 'HEAD']);
    expect(await testMergeWorkspace(task, 'main', { kind: 'origin' })).toEqual({
      status: 'contained',
      baseSha,
    });
  });

  test('a branch with only an empty commit is clean, not falsely contained when main moves', async () => {
    const { task, git, advanceMain } = await fixture();
    await git(task, ['checkout', '-B', 'cairn/empty-task', 'origin/main']);
    await git(task, ['commit', '--allow-empty', '-m', 'empty checkpoint']);
    const baseSha = await advanceMain('header\nbody\nfooter\n', 'update notes only');
    expect(await testMergeWorkspace(task, 'main', { kind: 'origin' })).toEqual({
      status: 'clean',
      baseSha,
    });
  });
});
