import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { resolveBaseRef } from '../ops/ci/classify-changes.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CI_YML = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('ci.yml delegates base_ref resolution to scripts/ops/ci/classify-changes.mjs', () => {
  assert.match(CI_YML, /run:\s*node scripts\/ops\/ci\/classify-changes\.mjs/);
});

test('ci.yml uses HEAD^1 for pull_request merge refs and EVENT_BASE for merge_group (#6305)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ci-pr-base-'));
  try {
    git(dir, ['init', '-b', 'main']);
    writeFileSync(join(dir, 'base.txt'), 'base\n');
    git(dir, ['add', 'base.txt']);
    git(dir, ['commit', '-m', 'base']);
    const staleBaseSha = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', '-b', 'pr-branch']);
    writeFileSync(join(dir, 'my-pr.ts'), 'export const pr = 1;\n');
    git(dir, ['add', 'my-pr.ts']);
    git(dir, ['commit', '-m', 'pr change']);

    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'other-pr.ts'), 'export const other = 2;\n');
    git(dir, ['add', 'other-pr.ts']);
    git(dir, ['commit', '-m', 'newer main commit']);
    const newerMainSha = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['merge', '--no-ff', 'pr-branch', '-m', 'merge ref']);

    const prBase = resolveBaseRef({ eventName: 'pull_request', eventBase: staleBaseSha, cwd: dir });
    assert.equal(prBase, newerMainSha);
    assert.equal(git(dir, ['diff', '--name-only', prBase, 'HEAD']), 'my-pr.ts');

    const mgBase = resolveBaseRef({ eventName: 'merge_group', eventBase: staleBaseSha, cwd: dir });
    assert.equal(mgBase, staleBaseSha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a merge-queue run is classified by every entry it lands, not only its own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ci-queue-base-'));
  try {
    git(dir, ['init', '-b', 'main']);
    const commit = (file) => {
      writeFileSync(join(dir, file), `${file}\n`);
      git(dir, ['add', file]);
      git(dir, ['commit', '-m', file]);
      return git(dir, ['rev-parse', 'HEAD']);
    };
    const mainSha = commit('base.txt');
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainSha]);
    git(dir, ['checkout', '-b', 'queue']);
    const entryAhead = commit('web.tsx');
    commit('docs.md');
    const base = resolveBaseRef({ eventName: 'merge_group', eventBase: entryAhead, cwd: dir });
    assert.equal(git(dir, ['diff', '--name-only', base, 'HEAD']), 'docs.md\nweb.tsx');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
