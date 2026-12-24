import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DRIZZLE = 'apps/server/drizzle';
const JOURNAL = `${DRIZZLE}/meta/_journal.json`;
const BREAKPOINT = '\n--> statement-breakpoint\n';

function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

function tryGit(cwd, args) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_EDITOR: 'true' },
  });
}

const numberOf = (tag) => Number(tag.split('_')[0]);

function addedMigrations(cwd) {
  const base = git(cwd, ['merge-base', 'origin/main', 'HEAD']);
  const added = git(cwd, [
    'diff',
    '--name-only',
    '--diff-filter=A',
    base,
    'HEAD',
    '--',
    `${DRIZZLE}/*.sql`,
  ])
    .split('\n')
    .filter(Boolean);
  if (added.length === 0) return [];
  const journal = JSON.parse(git(cwd, ['show', `HEAD:${JOURNAL}`])).entries;
  const order = journal.map((entry) => `${DRIZZLE}/${entry.tag}.sql`);
  const rank = (file) => (order.includes(file) ? order.indexOf(file) : order.length);
  return added
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((file) => {
      const tag = file.slice(DRIZZLE.length + 1, -'.sql'.length);
      const entry = journal.find((candidate) => candidate.tag === tag);
      return {
        tag,
        name: tag.replace(/^\d+_/, ''),
        when: entry?.when ?? 0,
        sql: git(cwd, ['show', `HEAD:${file}`]),
      };
    });
}

export function migrationCollision(cwd) {
  const branch = addedMigrations(cwd);
  if (branch.length === 0) return null;
  const main = JSON.parse(git(cwd, ['show', `origin/main:${JOURNAL}`])).entries;
  const highest = Math.max(-1, ...main.map((entry) => numberOf(entry.tag)));
  const latest = Math.max(0, ...main.map((entry) => entry.when));
  const stale = branch.filter(
    (migration) => numberOf(migration.tag) <= highest || migration.when <= latest,
  );
  return stale.length === 0 ? null : branch;
}

export function drizzleGenerate(cwd, name) {
  const server = resolve(cwd, 'apps/server');
  const run = (extra) =>
    spawnSync(
      resolve(server, 'node_modules/.bin/drizzle-kit'),
      ['generate', '--name', name, ...extra],
      {
        cwd: server,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
  const first = run([]);
  if (first.status !== 0) return false;
  if (/No schema changes/.test(first.stdout)) return run(['--custom']).status === 0;
  return true;
}

function rebaseKeepingMainMigrations(cwd) {
  let step = tryGit(cwd, ['rebase', 'origin/main']);
  while (step.status !== 0) {
    const conflicted = git(cwd, ['diff', '--name-only', '--diff-filter=U'])
      .split('\n')
      .filter(Boolean);
    const other = conflicted.filter((path) => !path.startsWith(`${DRIZZLE}/`));
    if (conflicted.length === 0 || other.length > 0) {
      tryGit(cwd, ['rebase', '--abort']);
      return { ok: false, conflicts: other.length > 0 ? other : [step.stderr.trim()] };
    }
    for (const path of conflicted) {
      if (tryGit(cwd, ['cat-file', '-e', `origin/main:${path}`]).status === 0)
        git(cwd, ['checkout', 'origin/main', '--', path]);
      else git(cwd, ['rm', '-q', '--', path]);
    }
    step =
      tryGit(cwd, ['diff', '--cached', '--quiet']).status === 0
        ? tryGit(cwd, ['rebase', '--skip'])
        : tryGit(cwd, ['rebase', '--continue']);
  }
  return { ok: true };
}

export function repairMigrations({ cwd, generate = drizzleGenerate, log = console.log }) {
  const branch = migrationCollision(cwd);
  if (branch === null) return { repaired: false };
  const rebased = rebaseKeepingMainMigrations(cwd);
  if (!rebased.ok) return { repaired: false, conflicts: rebased.conflicts };
  for (const path of git(cwd, [
    'diff',
    '--name-only',
    '--diff-filter=A',
    'origin/main',
    'HEAD',
    '--',
    DRIZZLE,
  ])
    .split('\n')
    .filter(Boolean))
    git(cwd, ['rm', '-q', '--', path]);
  git(cwd, ['checkout', 'origin/main', '--', DRIZZLE]);
  const name = branch.map((migration) => migration.name).join('_');
  if (!generate(cwd, name)) {
    git(cwd, ['checkout', 'HEAD', '--', DRIZZLE]);
    for (const path of git(cwd, ['ls-files', '--others', '--exclude-standard', '--', DRIZZLE])
      .split('\n')
      .filter(Boolean))
      unlinkSync(resolve(cwd, path));
    return { repaired: false, conflicts: ['drizzle-kit generate did not finish'] };
  }
  const entries = JSON.parse(readFileSync(resolve(cwd, JOURNAL), 'utf8')).entries;
  const tag = entries.at(-1).tag;
  writeFileSync(
    resolve(cwd, `${DRIZZLE}/${tag}.sql`),
    `${branch.map((migration) => migration.sql).join(BREAKPOINT)}\n`,
  );
  git(cwd, ['add', '--', DRIZZLE]);
  git(cwd, [
    'commit',
    '--quiet',
    '-m',
    `fix(drizzle): renumber ${branch.map((migration) => migration.tag).join(', ')} to ${tag} after origin/main moved`,
  ]);
  log(
    `[preflight] rebased onto origin/main and renumbered ${branch.map((migration) => migration.tag).join(', ')} to ${tag}`,
  );
  return { repaired: true, tag };
}
