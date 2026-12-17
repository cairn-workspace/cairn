import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS_DIR = 'scripts/ops';

function gitIn(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: (result.stdout ?? '').trim() };
}

export function staleOpsScripts({ cwd, fetch = true, git = gitIn } = {}) {
  if (git(cwd, ['rev-parse', '--git-dir']).status !== 0) return { stale: false, files: [] };
  if (fetch) git(cwd, ['fetch', '--quiet', 'origin', 'main']);
  if (git(cwd, ['rev-parse', '--verify', '--quiet', 'origin/main']).status !== 0) {
    return { stale: false, files: [] };
  }
  const log = git(cwd, [
    'log',
    '--name-only',
    '--format=',
    'HEAD..origin/main',
    '--',
    OPS_DIR,
  ]);
  if (log.status !== 0) return { stale: false, files: [] };
  const files = [...new Set(log.stdout.split('\n').filter((line) => line !== ''))].sort();
  return {
    stale: files.length > 0,
    files,
    head: git(cwd, ['rev-parse', '--short', 'HEAD']).stdout,
    main: git(cwd, ['rev-parse', '--short', 'origin/main']).stdout,
  };
}

export function staleOpsMessage(tool, result) {
  const shown = result.files.slice(0, 8).join(', ');
  const more = result.files.length > 8 ? ` (+${result.files.length - 8} more)` : '';
  return [
    `[${tool}] refused: this checkout's scripts/ops is behind origin/main (HEAD ${result.head}, origin/main ${result.main}); changed on main since: ${shown}${more}.`,
    `[${tool}] A verdict from outdated ops scripts can report failures the current scripts no longer report, so none was produced.`,
    `[${tool}] Run it from an up-to-date worktree: git fetch origin main && git worktree add <dir> origin/main, or rebase this branch onto origin/main.`,
  ].join('\n');
}

export function refuseIfOpsScriptsStale(tool, { cwd, fetch = true } = {}) {
  const here = cwd ?? resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const result = staleOpsScripts({ cwd: here, fetch });
  if (!result.stale) return;
  console.error(staleOpsMessage(tool, result));
  process.exit(2);
}
