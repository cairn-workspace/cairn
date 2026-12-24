import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function buildLocalVerifySteps() {
  return [
    { name: 'lint', cmd: ['pnpm', 'lint'] },
    { name: 'typecheck', cmd: ['pnpm', 'typecheck'] },
    { name: 'import-cycle-gate', cmd: ['node', 'scripts/gates/import-cycle-gate.mjs'] },
    { name: 'type-escape-ratchet', cmd: ['node', 'scripts/gates/type-escape-ratchet.mjs'] },
    { name: 'comment-source-gate', cmd: ['node', 'scripts/gates/comment-source-gate.mjs'] },
    { name: 'file-lines-ratchet', cmd: ['node', 'scripts/gates/file-lines-ratchet.mjs'] },
    { name: 'public-content-gate', cmd: ['node', 'scripts/gates/public-content-gate.mjs'] },
    { name: 'test:changed', cmd: ['pnpm', 'test:changed'] },
  ];
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const steps = buildLocalVerifySteps();
  const timings = [];
  const startedAll = Date.now();

  for (const step of steps) {
    if (dryRun) {
      console.log(`[verify:local] dry-run ${step.name}: ${step.cmd.join(' ')}`);
      continue;
    }
    const started = Date.now();
    console.log(`[verify:local] ${step.name}: ${step.cmd.join(' ')}`);
    const result = spawnSync(step.cmd[0], step.cmd.slice(1), {
      stdio: 'inherit',
      env: process.env,
    });
    const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
    timings.push({ name: step.name, elapsedSec, ok: result.status === 0 });
    if (result.status !== 0) {
      console.error(`[verify:local] failed at ${step.name} after ${elapsedSec}s`);
      return result.status ?? 1;
    }
  }

  if (!dryRun) {
    const totalSec = ((Date.now() - startedAll) / 1000).toFixed(1);
    const summary = timings.map((t) => `${t.name}=${t.elapsedSec}s`).join(' ');
    console.log(`[verify:local] passed in ${totalSec}s (${summary})`);
  }
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
