import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND, ENV_VARS } from '@cairn/shared';
import { buildRunnerPackages } from '../src/services/machines/runner-package-build.js';
import { RUNNER_PACKAGES_DIR_NAME } from '../src/services/machines/runner-packages.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const home = process.env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName);
const outDir = resolve(
  process.env.CAIRN_RUNNER_PACKAGES_DIR ?? join(home, RUNNER_PACKAGES_DIR_NAME),
);
const version =
  process.env.CAIRN_BUILD_VERSION?.trim() ||
  `0.1.${execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()}`;

const manifest = buildRunnerPackages({ repoRoot, outDir, version });
console.log(`built runner ${manifest.version} (protocol ${manifest.protocol}) into ${outDir}`);
