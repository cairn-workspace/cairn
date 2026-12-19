import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import { isCleanRebaseOf } from './rebase-equivalence.mjs';
import { runWholeRepoGates, WHOLE_REPO_GATES } from './whole-repo-gates.mjs';

const ratchet = join(import.meta.dirname, '../../../scripts/gates/type-escape-ratchet.mjs');
const CAST = 'export const value = {} as unknown as string;\n';

test('every whole-repo gate named for the landing refusal is a script that exists', () => {
  for (const gate of WHOLE_REPO_GATES) {
    assert.match(gate.command[1], /^scripts\/gates\/[\w-]+\.mjs$/);
  }
  assert.deepEqual(
    WHOLE_REPO_GATES.map((gate) => gate.name),
    [
      'type-escape-ratchet',
      'file-lines-ratchet',
      'import-cycle-gate',
      'unicode-text-matching-gate',
      'oar-boundary-gate',
      'migration-main-gate',
    ],
  );
});

test('two lanes that each stay under the type-escape baseline are refused together after a clean rebase', () => {
  const dir = makeTestTempDir('whole-repo-gates-');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    const commitCast = (file, message) => {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', file), CAST);
      git('add', `src/${file}`);
      git('commit', '-q', '-m', message);
    };
    const gates = [
      {
        name: 'type-escape-ratchet',
        command: ['node', ratchet, '--root', dir, '--min-files', '0'],
      },
    ];
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'lane@example.test');
    git('config', 'user.name', 'lane');
    commitCast('base.ts', 'base');
    writeFileSync(
      join(dir, 'baseline.json'),
      `${JSON.stringify({ asUnknownAs: 2, asAny: 0, biomeIgnore: 0 })}\n`,
    );
    gates[0].command.push('--baseline', join(dir, 'baseline.json'));
    git('add', 'baseline.json');
    git('commit', '-q', '-m', 'baseline');

    git('checkout', '-q', '-b', 'lane-a');
    commitCast('a.ts', 'lane a');
    const tipA = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    git('checkout', '-q', '-b', 'lane-b');
    commitCast('b.ts', 'lane b');
    const testedB = git('rev-parse', 'HEAD');

    git('checkout', '-q', 'lane-a');
    assert.equal(runWholeRepoGates({ cwd: dir, gates }).ok, true);
    git('checkout', '-q', 'lane-b');
    assert.equal(runWholeRepoGates({ cwd: dir, gates }).ok, true);

    git('branch', '-f', 'main', tipA);
    git('rebase', '-q', 'main');
    const rebasedB = git('rev-parse', 'HEAD');
    assert.equal(
      isCleanRebaseOf({ cwd: dir, baseRef: 'main', testedSha: testedB, headSha: rebasedB }),
      true,
    );

    const refusal = runWholeRepoGates({ cwd: dir, gates });
    assert.equal(refusal.ok, false);
    assert.equal(refusal.gate, 'type-escape-ratchet');
    assert.match(refusal.output, /asUnknownAs: 3 > baseline 2/);
  } finally {
    releaseTestTempDir(dir);
  }
});
