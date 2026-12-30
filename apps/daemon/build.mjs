import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  assertSelfContainedBundle,
  createBundlerCompatPlugin,
} from '../../scripts/release/esbuild-bundle-guard.mjs';
import { resolveBuildVersion } from '../server/build-info-resolve.mjs';
import { buildPiRpcEntry } from '../server/pi-rpc-build.mjs';
import { EXTERNALS } from './externals.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.CAIRN_DAEMON_BUILD_OUTDIR?.trim() || 'dist';
const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const releaseVersionPlugin = {
  name: 'cairn-daemon-build-info',
  setup(b) {
    const version = resolveBuildVersion({ cwd: root });
    b.onLoad({ filter: /src[\\/]machine[\\/]build-info\.ts$/ }, () => ({
      contents: `export const DAEMON_BUILD_RELEASE_VERSION = ${JSON.stringify(version)};\n`,
      loader: 'js',
    }));
    b.onLoad({ filter: /src[\\/]machine[\\/]version\.ts$/ }, () => ({
      contents: `export const DAEMON_VERSION = ${JSON.stringify(pkgVersion)};\n`,
      loader: 'js',
    }));
  },
};

// esbuild CJS wrapper leaves pino's top-level require without a real require in the bundle.
const banner = [
  '#!/usr/bin/env node',
  // Aliased: bundled deps may import `createRequire` from "module"; an unaliased
  // banner binding makes the single-file ESM bundle fail to parse (duplicate declaration).
  "import { createRequire as __cairnCreateRequire } from 'node:module';",
  'const require = __cairnCreateRequire(import.meta.url);',
].join('\n');

const cliOutfile = resolve(root, outDir, 'cli.mjs');

await build({
  entryPoints: ['src/cli.ts'],
  outfile: cliOutfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: EXTERNALS,
  plugins: [releaseVersionPlugin, createBundlerCompatPlugin()],
  banner: { js: banner },
  sourcemap: true,
  logLevel: 'info',
});

await buildPiRpcEntry(resolve(root, outDir, 'pi-rpc-entry.mjs'));

// Spawned as a standalone stdio process for every host-tools MCP server so runtime
// preloadMCPServers does not pay monolithic cli.mjs startup latency.
const mcpBridgeOutfile = resolve(root, outDir, 'cairn-oar-mcp-bridge.mjs');
await build({
  entryPoints: [resolve(root, '../../packages/oar-runtime/src/bin/cairn-oar-mcp-bridge.ts')],
  outfile: mcpBridgeOutfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  plugins: [createBundlerCompatPlugin()],
  // The entry keeps its own hashbang; the banner adds only the require shim.
  banner: { js: banner.split('\n').slice(1).join('\n') },
  sourcemap: false,
  logLevel: 'info',
});

assertSelfContainedBundle(cliOutfile);
assertSelfContainedBundle(mcpBridgeOutfile);
execFileSync(process.execPath, ['--check', cliOutfile], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', mcpBridgeOutfile], { stdio: 'inherit' });
