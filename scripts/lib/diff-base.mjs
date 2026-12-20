import { spawnSync } from 'node:child_process';

export function mergeBase(cwd, configured) {
  const run = spawnSync('git', ['merge-base', 'HEAD', configured], {
    cwd,
    encoding: 'utf8',
  });
  return run.status === 0 ? run.stdout.trim() : '';
}
