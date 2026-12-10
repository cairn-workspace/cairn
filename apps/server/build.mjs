import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { resolveBuildVersion } from './build-info-resolve.mjs';
import { buildPiRpcEntry } from './pi-rpc-build.mjs';

const root = dirname(fileURLToPath(import.meta.url));

const bundleFormFlag = {
  name: 'cairn-bundle-form',
  setup(b) {
    b.onLoad({ filter: /src[\\/]bundle-form\.ts$/ }, () => ({
      contents: 'export const BUNDLED_FORM = true;',
      loader: 'js',
    }));
  },
};

function resolveBuildCommit() {
  const fromEnv = (
    process.env.CAIRN_BUILD_COMMIT ||
    process.env.RELEASE_SHA ||
    process.env.GITHUB_SHA ||
    ''
  ).trim();
  if (fromEnv !== '') return fromEnv.slice(0, 7);
  try {
    const head = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return head !== '' ? head : null;
  } catch {
    return null;
  }
}

const serverBuildInfoPlugin = {
  name: 'cairn-server-build-info',
  setup(b) {
    const version = resolveBuildVersion({ cwd: root });
    const commit = resolveBuildCommit();
    b.onLoad({ filter: /src[\\/]build-info\.ts$/ }, () => ({
      contents: [
        `export const SERVER_BUILD_VERSION = ${JSON.stringify(version)};`,
        `export const SERVER_BUILD_COMMIT = ${JSON.stringify(commit)};`,
      ].join('\n'),
      loader: 'js',
    }));
  },
};

const banner = [
  '#!/usr/bin/env node',
  "import { createRequire as __cairnCreateRequire } from 'node:module';",
  'const require = __cairnCreateRequire(import.meta.url);',
].join('\n');

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  plugins: [bundleFormFlag, serverBuildInfoPlugin],
  banner: { js: banner },
  sourcemap: true,
  logLevel: 'info',
});

await build({
  entryPoints: ['src/rehearse-migrations.ts'],
  outfile: 'dist/rehearse-migrations.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  banner: { js: banner },
  sourcemap: false,
  logLevel: 'info',
});

await buildPiRpcEntry(resolve(root, 'dist/pi-rpc-entry.mjs'));

execFileSync(process.execPath, ['--check', resolve(root, 'dist/index.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', resolve(root, 'dist/rehearse-migrations.mjs')], {
  stdio: 'inherit',
});

mkdirSync(resolve(root, 'dist'), { recursive: true });
// Photon is a direct server dependency, so resolve its wasm directly.
const photonRequire = createRequire(import.meta.url);
copyFileSync(
  photonRequire.resolve('@silvia-odwyer/photon/photon_rs_bg.wasm'),
  resolve(root, 'dist/photon_rs_bg.wasm'),
);
