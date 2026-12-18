#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const port = process.env.PERF_PORT ?? '8498';
const webDir = process.env.PERF_WEB_DIR ?? resolve(import.meta.dirname, '..');
const outDir = 'perf/dist';

if (process.env.PERF_SKIP_BUILD !== '1') {
  const build = spawnSync('pnpm', ['exec', 'vite', 'build', '--outDir', outDir, '--emptyOutDir'], {
    cwd: webDir,
    stdio: 'inherit',
  });
  if ((build.status ?? 1) !== 0) process.exit(build.status ?? 1);
}
const preview = spawn(
  'pnpm',
  ['exec', 'vite', 'preview', '--outDir', outDir, '--host', '127.0.0.1', '--port', port, '--strictPort'],
  { cwd: webDir, stdio: 'inherit' },
);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => preview.kill(sig));
preview.on('exit', (code) => process.exit(code ?? 0));
