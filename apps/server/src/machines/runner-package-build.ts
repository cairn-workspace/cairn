import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_PROTOCOL_VERSION, type RunnerReleaseManifest } from '@cairn/shared';
import { RUNNER_FEED_TAG, RUNNER_MANIFEST_NAME } from './runner-packages.js';

export const RUNNER_PACKAGE_PLATFORMS = [
  { os: 'linux', arch: 'x64' },
  { os: 'darwin', arch: 'arm64' },
  { os: 'darwin', arch: 'x64' },
] as const;

export function runnerArchiveName(version: string, key: string): string {
  return `cairn-runner-${version}-${key}.tar.gz`;
}

/** Writes the manifest last, so a half-built directory never advertises packages it lacks. */
export function writeRunnerManifest(outDir: string, version: string, keys: readonly string[]) {
  const files: RunnerReleaseManifest['files'] = {};
  for (const key of keys) {
    const name = runnerArchiveName(version, key);
    const path = join(outDir, name);
    files[key] = {
      name,
      size: statSync(path).size,
      sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    };
  }
  const manifest: RunnerReleaseManifest = {
    version,
    tag: RUNNER_FEED_TAG,
    protocol: RUNNER_PROTOCOL_VERSION,
    publishedAt: new Date().toISOString(),
    files,
  };
  const target = join(outDir, RUNNER_MANIFEST_NAME);
  const pending = `${target}.part`;
  writeFileSync(pending, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(pending, target);
  return manifest;
}

/** Cross-packs every platform on this machine with scripts/ops/release/stage-runner.mjs (--ignore-scripts). */
export function buildRunnerPackages(input: { repoRoot: string; outDir: string; version: string }) {
  const { repoRoot, outDir, version } = input;
  mkdirSync(outDir, { recursive: true });
  rmSync(join(outDir, RUNNER_MANIFEST_NAME), { force: true });
  const env = { ...process.env, CAIRN_BUILD_VERSION: version };
  execFileSync('pnpm', ['--filter', '@xiechimon/cairn-cli', 'build'], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  });
  const keys: string[] = [];
  for (const { os, arch } of RUNNER_PACKAGE_PLATFORMS) {
    const key = `${os}-${arch}`;
    execFileSync('node', ['scripts/ops/release/stage-runner.mjs'], {
      cwd: repoRoot,
      env: { ...env, PLATFORM: os, ARCH: arch },
      stdio: 'inherit',
    });
    execFileSync(
      'tar',
      [
        '--numeric-owner',
        '--owner=0',
        '--group=0',
        '-C',
        join(repoRoot, 'apps/daemon/.staged-runner'),
        '-czf',
        join(outDir, runnerArchiveName(version, key)),
        '.',
      ],
      { stdio: 'inherit' },
    );
    keys.push(key);
  }
  return writeRunnerManifest(outDir, version, keys);
}
