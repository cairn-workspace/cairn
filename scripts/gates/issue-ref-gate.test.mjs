import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  evaluateIssueClosingIntent,
  evaluateIssueReference,
  extractIssueLinks,
  hasIssueReference,
  isExemptFromIssueRef,
  parseArgs,
} from './issue-ref-gate.mjs';

const GATE_SCRIPT = resolve(import.meta.dirname, 'issue-ref-gate.mjs');

function initRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-issue-ref-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  git(['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), 'init\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'chore: init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  return { dir, git, baseSha };
}

test('hasIssueReference matches GitHub issue numbers in title, body, or commits', () => {
  assert.equal(hasIssueReference(['feat(server): add check (#6204)']), true);
  assert.equal(hasIssueReference(['Closes #42']), true);
  assert.equal(hasIssueReference(['refs cairn-workspace/cairn#6204']), true);
  assert.equal(hasIssueReference(['feat(server): add check without ref']), false);
  assert.equal(hasIssueReference(['#0 is not a valid issue number']), false);
});

test('isExemptFromIssueRef exempts docs-only, test-only, and release/deps commits', () => {
  assert.equal(isExemptFromIssueRef({ changedFiles: ['docs/guide.md', 'README.md'] }).exempt, true);
  assert.equal(
    isExemptFromIssueRef({ changedFiles: ['apps/server/test/foo.test.ts'] }).exempt,
    true,
  );
  assert.equal(
    isExemptFromIssueRef({
      changedFiles: ['package.json'],
      commitMessages: ['chore(release): v1.2.3'],
    }).exempt,
    true,
  );
  assert.equal(
    isExemptFromIssueRef({
      changedFiles: ['apps/server/src/index.ts'],
      commitMessages: ['feat(server): add endpoint'],
    }).exempt,
    false,
  );
});

test('evaluateIssueReference flags non-exempt changes without issue reference', () => {
  const fail = evaluateIssueReference({
    changedFiles: ['apps/server/src/index.ts'],
    commitMessages: ['feat(server): add endpoint'],
    title: 'feat(server): add endpoint',
    body: 'No issue link here',
  });
  assert.equal(fail.ok, false);

  const passByBody = evaluateIssueReference({
    changedFiles: ['apps/server/src/index.ts'],
    commitMessages: ['feat(server): add endpoint'],
    title: 'feat(server): add endpoint',
    body: 'Closes #6204',
  });
  assert.equal(passByBody.ok, true);
  assert.equal(passByBody.exempt, false);
});

test('parseArgs validates mode and reads env defaults', () => {
  const parsed = parseArgs([], {
    PREPUSH_BASE_SHA: 'abc123',
    ISSUE_REF_GATE_MODE: 'enforce',
    PR_TITLE: 'fix: test (#6204)',
  });
  assert.equal(parsed.baseRef, 'abc123');
  assert.equal(parsed.mode, 'enforce');
  assert.equal(parsed.title, 'fix: test (#6204)');
  assert.throws(() => parseArgs(['--mode', 'invalid']), /Invalid --mode/);
});

test('CLI warns without failing in warn mode and fails in enforce mode when issue ref is missing', (t) => {
  const { dir, git, baseSha } = initRepo(t);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/app.ts'), 'export const x = 1;\n');
  git(['add', 'src/app.ts']);
  git(['commit', '-m', 'feat: add app without issue']);

  const warnRun = spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--root', dir, '--base', baseSha, '--mode', 'warn'],
    { encoding: 'utf8' },
  );
  assert.equal(warnRun.status, 0);
  assert.match(warnRun.stderr, /WARN: missing GitHub issue reference/);

  const enforceRun = spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--root', dir, '--base', baseSha, '--mode', 'enforce'],
    { encoding: 'utf8' },
  );
  assert.equal(enforceRun.status, 1);
  assert.match(enforceRun.stderr, /FAIL: missing GitHub issue reference/);

  const passWithTitle = spawnSync(
    process.execPath,
    [
      GATE_SCRIPT,
      '--root',
      dir,
      '--base',
      baseSha,
      '--mode',
      'enforce',
      '--title',
      'feat: add app (#6204)',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(passWithTitle.status, 0);
  assert.match(passWithTitle.stdout, /PASS/);
});

test('extractIssueLinks distinguishes closing keywords from Refs-only references', () => {
  assert.deepEqual(
    extractIssueLinks([
      'feat: done (Closes #7044, Refs #6928)',
      'Fixes: cairn-workspace/cairn#7053',
    ]),
    { closes: [7044, 7053], refsOnly: [6928] },
  );
  assert.deepEqual(extractIssueLinks(['Resolved #12 and mentions #12 again, plus #34']), {
    closes: [12],
    refsOnly: [34],
  });
  assert.deepEqual(extractIssueLinks(['feat: partial work (Refs #7053 #6819)']), {
    closes: [],
    refsOnly: [7053, 6819],
  });
});

test('evaluateIssueClosingIntent blocks unacknowledged Refs-only changes and allows explicit intent', () => {
  const srcFiles = ['apps/server/src/index.ts'];

  const blocked = evaluateIssueClosingIntent({
    changedFiles: srcFiles,
    commitMessages: ['feat(shared): registry (Refs #7053 #6819)'],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'refs-without-close');
  assert.deepEqual(blocked.refsOnly, [7053, 6819]);

  // Prose mentioning "Refs-only" must NOT bypass the closing-intent guard.
  const proseBlocked = evaluateIssueClosingIntent({
    changedFiles: srcFiles,
    commitMessages: ['fix(landing): enforce closing intent for Refs-only branches (Refs #7097)'],
  });
  assert.equal(proseBlocked.ok, false);
  assert.equal(proseBlocked.status, 'refs-without-close');
  assert.deepEqual(proseBlocked.refsOnly, [7097]);

  assert.equal(
    evaluateIssueClosingIntent({
      changedFiles: srcFiles,
      commitMessages: ['feat(shared): registry (Refs #7053)'],
      explicitCloses: [7053],
    }).status,
    'closes',
  );

  assert.equal(
    evaluateIssueClosingIntent({
      changedFiles: srcFiles,
      commitMessages: ['feat(shared): registry (Refs #7053)'],
      allowRefsOnly: true,
    }).status,
    'refs-only-acknowledged',
  );

  assert.equal(
    evaluateIssueClosingIntent({
      changedFiles: srcFiles,
      commitMessages: ['feat(shared): part 1 (Refs #7053)\n\nPartial-Issue: #7053'],
    }).status,
    'refs-only-acknowledged',
  );

  assert.equal(
    evaluateIssueClosingIntent({
      changedFiles: srcFiles,
      commitMessages: ['feat(eval): real chain (Closes #7044, Refs #6928)'],
    }).status,
    'closes',
  );

  assert.equal(
    evaluateIssueClosingIntent({
      changedFiles: ['docs/ops/landing.md'],
      commitMessages: ['docs: note (Refs #7053)'],
    }).status,
    'exempt',
  );

  assert.equal(
    evaluateIssueClosingIntent({
      changedFiles: srcFiles,
      commitMessages: ['fix: small tweak without issue'],
    }).status,
    'no-ref',
  );
});

test('CLI emits WARN when non-exempt commit only uses Refs without Closes', (t) => {
  const { dir, git, baseSha } = initRepo(t);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/app.ts'), 'export const x = 2;\n');
  git(['add', 'src/app.ts']);
  git(['commit', '-m', 'feat: update app (Refs #7053)']);

  const run = spawnSync(
    process.execPath,
    [GATE_SCRIPT, '--root', dir, '--base', baseSha, '--mode', 'warn'],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0);
  assert.match(run.stdout, /PASS/);
  assert.match(run.stderr, /WARN: commits only reference #7053 \(Refs\) and close no issue/);
});
