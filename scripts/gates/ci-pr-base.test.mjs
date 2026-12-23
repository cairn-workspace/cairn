import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CI_YML = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');

function extractBaseRefScript() {
  const start = CI_YML.indexOf('          base_ref=""');
  const end = CI_YML.indexOf('          if [ -z "$base_ref" ]; then', start);
  assert.ok(start !== -1 && end !== -1, 'base_ref block must exist in .github/workflows/ci.yml');
  return CI_YML.slice(start, end)
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
}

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

test('ci.yml uses HEAD^1 for pull_request merge refs and EVENT_BASE for merge_group (#6305)', () => {
  const snippet = extractBaseRefScript();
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

    const runSnippet = (eventName, eventBase) =>
      execFileSync('bash', ['-ec', `${snippet}\nprintf '%s\\n' "$base_ref"`], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, EVENT_NAME: eventName, EVENT_BASE: eventBase },
      }).trim();

    const prBase = runSnippet('pull_request', staleBaseSha);
    assert.equal(prBase, newerMainSha);
    assert.equal(git(dir, ['diff', '--name-only', prBase, 'HEAD']), 'my-pr.ts');

    const mgBase = runSnippet('merge_group', staleBaseSha);
    assert.equal(mgBase, staleBaseSha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a merge-queue run is classified by every entry it lands, not only its own', () => {
  const snippet = extractBaseRefScript();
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
    const base = execFileSync('bash', ['-ec', `${snippet}\nprintf '%s\\n' "$base_ref"`], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, EVENT_NAME: 'merge_group', EVENT_BASE: entryAhead },
    }).trim();
    assert.equal(git(dir, ['diff', '--name-only', base, 'HEAD']), 'docs.md\nweb.tsx');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
