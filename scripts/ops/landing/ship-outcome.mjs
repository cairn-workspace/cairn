import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripAnsi } from './ops-output.mjs';

export const SHIP_OUTCOME_FILE = 'cairn-ship-outcome.json';
export const SHIP_OUTCOME_TAIL_CHARS = 4000;

function outcomePath(worktreeDir) {
  const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], {
    cwd: worktreeDir,
    encoding: 'utf8',
  });
  return gitDir.status === 0 ? path.join(gitDir.stdout.trim(), SHIP_OUTCOME_FILE) : null;
}

export function recordShipStarted(worktreeDir) {
  const file = outcomePath(worktreeDir);
  if (file === null) return;
  fs.writeFileSync(
    file,
    `${JSON.stringify({ schema: 'cairn-ship-outcome/v1', state: 'running', pid: process.pid, at: Date.now() })}\n`,
  );
}

export function recordShipOutcome(worktreeDir, { exitCode, output }) {
  const file = outcomePath(worktreeDir);
  if (file === null) return;
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir, encoding: 'utf8' });
  const tail = stripAnsi(output ?? '')
    .trim()
    .slice(-SHIP_OUTCOME_TAIL_CHARS);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      schema: 'cairn-ship-outcome/v1',
      exitCode,
      at: Date.now(),
      head: head.status === 0 ? head.stdout.trim() : null,
      tail,
    })}\n`,
  );
}
