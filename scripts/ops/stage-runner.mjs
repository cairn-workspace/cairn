import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVirtualStore } from './check-virtual-store.mjs';
import { countFiles, pruneStagedRunner } from './prune-staged-runner.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const daemonDir = join(repoRoot, 'apps', 'daemon');
const target = resolve(process.env.RUNNER_STAGE_DIR ?? join(daemonDir, '.staged-runner'));
const platform = process.env.PLATFORM ?? process.platform;
const arch = process.env.ARCH ?? process.arch;

if (!existsSync(join(daemonDir, 'dist', 'cli.mjs'))) {
  console.error(
    'apps/daemon/dist/cli.mjs is missing; run: pnpm --filter @xiechimon/cairn-cli build',
  );
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
execFileSync(
  'pnpm',
  [
    '--filter',
    '@xiechimon/cairn-cli',
    'deploy',
    '--prod',
    '--ignore-scripts',
    '--config.node-linker=hoisted',
    '--config.package-import-method=copy',
    `--os=${platform}`,
    `--cpu=${arch}`,
    target,
  ],
  { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32' },
);

for (const leftover of ['node_modules/.bin', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
  rmSync(join(target, leftover), { recursive: true, force: true });
}
for (const name of readdirSync(join(target, 'dist'))) {
  if (name.endsWith('.map')) rmSync(join(target, 'dist', name));
}

const filesBeforePrune = countFiles(target);
const { removedFiles, removedDirs } = pruneStagedRunner(target);
const filesAfterPrune = countFiles(target);
console.log(
  `pruned staged runner: -${removedFiles} files, -${removedDirs} dirs (${filesBeforePrune} -> ${filesAfterPrune})`,
);

checkVirtualStore(target);
console.log(`staged the Cairn Runner into ${target}`);
