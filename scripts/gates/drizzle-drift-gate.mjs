import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertGateScope, resolveRepoGateMin } from '../lib/gate-scope.mjs';

const drizzleDir = resolve(process.cwd(), 'apps/server/drizzle');
const sqlFiles = existsSync(drizzleDir)
  ? readdirSync(drizzleDir).filter((f) => f.endsWith('.sql'))
  : [];
const minMigrations = resolveRepoGateMin({
  envVar: 'DRIZZLE_DRIFT_MIN_MIGRATIONS',
  repoMin: 200,
});
assertGateScope('drizzle-drift-gate', sqlFiles.length, minMigrations, 'drizzle migrations');

// drizzle-kit exits 0 when it cannot load the schema, so only its own words count as an answer.
const generated = spawnSync('pnpm', ['--filter', '@xiechimon/cairn', 'db:generate'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
const output = `${generated.stdout ?? ''}${generated.stderr ?? ''}`;
if (generated.status !== 0 || !output.includes('No schema changes')) {
  process.stdout.write(output);
  console.error(
    'drizzle-drift gate: the schema has a change without a migration, or drizzle-kit could not read it (output above); commit what `pnpm --filter @xiechimon/cairn db:generate` writes, see docs/ops/database-backup.md',
  );
  process.exit(1);
}

const status = spawnSync('git', ['status', '--porcelain', '--', 'apps/server/drizzle'], {
  encoding: 'utf8',
});
if (status.status !== 0) {
  console.error(status.stderr);
  process.exit(status.status ?? 1);
}
if (status.stdout.trim() !== '') {
  process.stdout.write(status.stdout);
  console.error('drizzle-drift gate: apps/server/drizzle has uncommitted output; commit it');
  process.exit(1);
}
console.log('drizzle-drift gate: committed output matches the schema');
