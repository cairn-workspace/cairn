#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const FINGERPRINT_FILE = '.e2e-fixture-fingerprint';

function parseArgs(argv) {
  let port = process.env.E2E_PORT ?? '8399';
  let distDir = process.env.E2E_DIST_DIR ?? '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) {
      port = argv[++i];
    } else if (argv[i] === '--distDir' && argv[i + 1]) {
      distDir = argv[++i];
    }
  }
  return { port, distDir };
}

function walkFiles(dir, out) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

export function computeFixtureFingerprint(repoRoot) {
  const hash = createHash('sha256');
  const roots = [
    join(repoRoot, 'pnpm-lock.yaml'),
    join(repoRoot, 'apps/web/package.json'),
    join(repoRoot, 'apps/web/vite.config.ts'),
    join(repoRoot, 'apps/web/tsconfig.json'),
    join(repoRoot, 'apps/web/index.html'),
    join(repoRoot, 'apps/web/public'),
    join(repoRoot, 'apps/web/src'),
    join(repoRoot, 'packages/shared/package.json'),
    join(repoRoot, 'packages/shared/src'),
  ];
  const files = [];
  for (const target of roots) {
    if (!existsSync(target)) continue;
    if (statSync(target).isDirectory()) walkFiles(target, files);
    else files.push(target);
  }
  files.sort();
  for (const file of files) {
    hash.update(file.slice(repoRoot.length));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function shouldUseCache(env = process.env) {
  if (env.CI === 'true' || env.CI === '1') return false;
  if (env.CAIRN_E2E_NO_CACHE === '1' || env.CAIRN_E2E_NO_CACHE === 'true') return false;
  return true;
}

export function isCacheValid({ distDir, fingerprint }) {
  const indexHtml = join(distDir, 'index.html');
  const stampFile = join(distDir, FINGERPRINT_FILE);
  if (!existsSync(indexHtml) || !existsSync(stampFile)) return false;
  return readFileSync(stampFile, 'utf8').trim() === fingerprint;
}

export function writeFingerprint({ distDir, fingerprint }) {
  writeFileSync(join(distDir, FINGERPRINT_FILE), `${fingerprint}\n`, 'utf8');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { port, distDir } = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(import.meta.dirname, '../..');
  const webDir = join(repoRoot, 'apps/web');
  const effectiveDistDir = distDir ? resolve(webDir, distDir) : join(webDir, 'dist');
  const outDirArgs = distDir ? ['--outDir', distDir] : [];
  const useCache = shouldUseCache(process.env);
  const fingerprint = useCache ? computeFixtureFingerprint(repoRoot) : '';

  if (useCache && isCacheValid({ distDir: effectiveDistDir, fingerprint })) {
    console.log(
      `[e2e] reusing cached fixture dist (${fingerprint.slice(0, 12)}) in ${effectiveDistDir}`,
    );
  } else {
    const build = spawnSync(
      'pnpm',
      ['exec', 'vite', 'build', '--mode', 'fixture', ...outDirArgs, '--emptyOutDir'],
      { cwd: webDir, stdio: 'inherit', env: process.env },
    );
    if ((build.status ?? 1) !== 0) {
      process.exit(build.status ?? 1);
    }
    if (useCache) {
      writeFingerprint({ distDir: effectiveDistDir, fingerprint });
    }
  }

  const preview = spawn(
    'pnpm',
    [
      'exec',
      'vite',
      'preview',
      ...outDirArgs,
      '--host',
      '127.0.0.1',
      '--port',
      port,
      '--strictPort',
    ],
    { cwd: webDir, stdio: 'inherit', env: process.env },
  );
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => preview.kill(sig));
  }
  preview.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}
