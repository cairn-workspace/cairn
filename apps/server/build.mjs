import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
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

// The Coordinator spawns the OAR MCP bridge as its own process (resolveCairnOarMcpBridgeScript), so it ships as a
// bundle beside index.mjs: a release carries no workspace packages.
await build({
  entryPoints: [resolve(root, '../../packages/oar-runtime/src/bin/cairn-oar-mcp-bridge.ts')],
  outfile: 'dist/cairn-oar-mcp-bridge.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // The entry keeps its own hashbang; the banner adds only the require shim.
  banner: { js: banner.split('\n').slice(1).join('\n') },
  sourcemap: false,
  logLevel: 'info',
});

// A release has no workspace packages on disk, so no bundle may look one up at run time.
for (const file of [
  'index.mjs',
  'pi-rpc-entry.mjs',
  'cairn-oar-mcp-bridge.mjs',
  'rehearse-migrations.mjs',
]) {
  const code = readFileSync(resolve(root, 'dist', file), 'utf8');
  const lookup = code.match(/(?:\bresolve|\bimport|\brequire)\(\s*["'`]@cairn\/[^"'`]*["'`]/);
  if (lookup !== null)
    throw new Error(`dist/${file} looks up a workspace package at run time: ${lookup[0]}`);
}

execFileSync(process.execPath, ['--check', resolve(root, 'dist/index.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', resolve(root, 'dist/cairn-oar-mcp-bridge.mjs')], {
  stdio: 'inherit',
});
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
