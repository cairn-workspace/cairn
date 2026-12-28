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

const status = spawnSync('git', ['status', '--porcelain', '--', 'apps/server/drizzle'], {
  encoding: 'utf8',
});
if (status.status !== 0) {
  console.error(status.stderr);
  process.exit(status.status ?? 1);
}
if (status.stdout.trim() !== '') {
  process.stdout.write(status.stdout);
  console.error(
    'drizzle-drift gate: apps/server/drizzle has uncommitted output; see docs/ops/database-backup.md and run `pnpm --filter @xiechimon/cairn db:generate` then `node scripts/gates/drizzle-drift-gate.mjs`',
  );
  process.exit(1);
}
console.log('drizzle-drift gate: committed output matches the schema');
