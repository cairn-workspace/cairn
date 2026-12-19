import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import { migrationCollision, repairMigrations } from './migration-repair.mjs';

const GATE = resolve('scripts/gates/migration-main-gate.mjs');
const identity = ['-c', 'user.email=lane@example.invalid', '-c', 'user.name=lane'];
const run = (cwd, ...args) =>
  execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8' }).trim();

function addMigration(cwd, idx, name, when, sql) {
  const tag = `${String(idx).padStart(4, '0')}_${name}`;
  const journalPath = join(cwd, 'apps/server/drizzle/meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  journal.entries.push({ idx, version: '6', when, tag, breakpoints: true });
  writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  writeFileSync(join(cwd, `apps/server/drizzle/${tag}.sql`), `${sql}\n`);
  writeFileSync(
    join(cwd, `apps/server/drizzle/meta/${String(idx).padStart(4, '0')}_snapshot.json`),
    `${JSON.stringify({ id: tag })}\n`,
  );
  return tag;
}

const stubGenerate = (cwd, name) => {
  const journal = JSON.parse(
    readFileSync(join(cwd, 'apps/server/drizzle/meta/_journal.json'), 'utf8'),
  );
  addMigration(cwd, journal.entries.length, name, Date.now(), 'GENERATED;');
  return true;
};

function laneBehindMain(root) {
  const origin = join(root, 'origin.git');
  const lane = join(root, 'lane');
  const other = join(root, 'other');
  run(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  run(root, 'clone', '--quiet', origin, other);
  mkdirSync(join(other, 'apps/server/drizzle/meta'), { recursive: true });
  writeFileSync(join(other, 'apps/server/drizzle/meta/_journal.json'), '{"entries":[]}\n');
  addMigration(other, 0, 'base', 1000, 'CREATE TABLE a (id text);');
  writeFileSync(join(other, 'shared.txt'), 'base\n');
  run(other, 'add', '.');
  run(other, 'commit', '--quiet', '-m', 'base');
  run(other, 'push', '--quiet', 'origin', 'HEAD:main');
  run(root, 'clone', '--quiet', origin, lane);
  run(lane, 'config', 'user.email', 'lane@example.invalid');
  run(lane, 'config', 'user.name', 'lane');
  run(lane, 'checkout', '--quiet', '-b', 'task');
  addMigration(lane, 1, 'retry_backoff', 2000, 'ALTER TABLE a ADD `retryAt` integer;');
  writeFileSync(join(lane, 'feature.txt'), 'feature\n');
  run(lane, 'add', '.');
  run(lane, 'commit', '--quiet', '-m', 'feat(retry): back off');
  addMigration(other, 1, 'coordinator_permissions', 3000, 'ALTER TABLE a ADD `perm` text;');
  run(other, 'add', '.');
  run(other, 'commit', '--quiet', '-m', 'feat(coord): permissions');
  run(other, 'push', '--quiet', 'origin', 'HEAD:main');
  run(lane, 'fetch', '--quiet', 'origin', 'main');
  return { lane, other };
}

test('a migration number taken by main is renumbered after rebasing, keeping the branch SQL', () => {
  const root = makeTestTempDir('migration-repair-');
  try {
    const { lane } = laneBehindMain(root);
    assert.notEqual(migrationCollision(lane), null);
    const result = repairMigrations({ cwd: lane, generate: stubGenerate, log: () => {} });
    assert.equal(result.repaired, true);
    assert.equal(result.tag, '0002_retry_backoff');
    assert.equal(run(lane, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD'), '');
    const tags = JSON.parse(
      readFileSync(join(lane, 'apps/server/drizzle/meta/_journal.json'), 'utf8'),
    ).entries.map((entry) => entry.tag);
    assert.deepEqual(tags, ['0000_base', '0001_coordinator_permissions', '0002_retry_backoff']);
    assert.equal(
      readFileSync(join(lane, 'apps/server/drizzle/0002_retry_backoff.sql'), 'utf8'),
      'ALTER TABLE a ADD `retryAt` integer;\n',
    );
    assert.equal(
      run(lane, 'show', 'HEAD:apps/server/drizzle/meta/0001_snapshot.json'),
      '{"id":"0001_coordinator_permissions"}',
    );
    assert.equal(readFileSync(join(lane, 'feature.txt'), 'utf8'), 'feature\n');
    assert.equal(run(lane, 'status', '--porcelain'), '');
    assert.equal(migrationCollision(lane), null);
    const gate = spawnSync(process.execPath, [GATE], { cwd: lane, encoding: 'utf8' });
    assert.equal(gate.status, 0, gate.stderr);
  } finally {
    releaseTestTempDir(root);
  }
});

test('a conflict outside the migrations aborts the rebase and leaves the branch as it was', () => {
  const root = makeTestTempDir('migration-repair-conflict-');
  try {
    const { lane, other } = laneBehindMain(root);
    writeFileSync(join(lane, 'shared.txt'), 'lane\n');
    run(lane, 'commit', '--quiet', '-am', 'lane edit');
    writeFileSync(join(other, 'shared.txt'), 'main\n');
    run(other, 'commit', '--quiet', '-am', 'main edit');
    run(other, 'push', '--quiet', 'origin', 'HEAD:main');
    run(lane, 'fetch', '--quiet', 'origin', 'main');
    const before = run(lane, 'rev-parse', 'HEAD');
    const result = repairMigrations({ cwd: lane, generate: stubGenerate, log: () => {} });
    assert.equal(result.repaired, false);
    assert.deepEqual(result.conflicts, ['shared.txt']);
    assert.equal(run(lane, 'rev-parse', 'HEAD'), before);
    assert.equal(run(lane, 'status', '--porcelain'), '');
  } finally {
    releaseTestTempDir(root);
  }
});
