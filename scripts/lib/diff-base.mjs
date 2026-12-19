import { spawnSync } from 'node:child_process';

export function mergeBase(cwd, configured) {
  const forcePushed = process.env.GITHUB_REF?.startsWith('refs/heads/preflight/') === true;
  const targets =
    forcePushed && configured !== 'origin/main' ? [configured, 'origin/main'] : [configured];
  for (const target of targets) {
    const run = spawnSync('git', ['merge-base', 'HEAD', target], {
      cwd,
      encoding: 'utf8',
    });
    if (run.status === 0) return run.stdout.trim();
  }
  return '';
}
