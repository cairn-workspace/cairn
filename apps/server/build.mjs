import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import {
  assertSelfContainedBundle,
  createBundlerCompatPlugin,
} from '../../scripts/release/esbuild-bundle-guard.mjs';
import { resolveBuildVersion } from './build-info-resolve.mjs';
import { buildPiRpcEntry } from './pi-rpc-build.mjs';

const root = dirname(fileURLToPath(import.meta.url));

const bundleFormFlag = {
  name: 'cairn-bundle-form',
  setup(b) {
    b.onLoad({ filter: /src[\\/]system[\\/]bundle-form\.ts$/ }, () => ({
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
    b.onLoad({ filter: /src[\\/]system[\\/]build-info\.ts$/ }, () => ({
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
  plugins: [bundleFormFlag, serverBuildInfoPlugin, createBundlerCompatPlugin()],
  banner: { js: banner },
  sourcemap: true,
  logLevel: 'info',
});

await build({
  entryPoints: ['src/system/rehearse-migrations.ts'],
  outfile: 'dist/rehearse-migrations.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  plugins: [createBundlerCompatPlugin()],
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
  plugins: [createBundlerCompatPlugin()],
  // The entry keeps its own hashbang; the banner adds only the require shim.
  banner: { js: banner.split('\n').slice(1).join('\n') },
  sourcemap: false,
  logLevel: 'info',
});

// --- Ship runtime deps that a release has no node_modules for (only better-sqlite3 is carried). ---
// Resolve from pi-coding-agent's install (the same package the RPC entry and bundled extensions come from).
const oarPkgDir = dirname(
  dirname(dirname(realpathSync(fileURLToPath(import.meta.resolve('@botiverse/oar/observe'))))),
);
const piCodingAgentDir = join(dirname(dirname(oarPkgDir)), '@earendil-works', 'pi-coding-agent');
const piRequire = createRequire(join(piCodingAgentDir, 'package.json'));

// quickjs-wasi wasm: the codemode worker loads it from disk at run time.
copyFileSync(piRequire.resolve('quickjs-wasi/quickjs.wasm'), resolve(root, 'dist/quickjs.wasm'));

// typebox: the codemode alias resolver needs real file paths. Ship the package beside dist/.
const typeboxRoot = dirname(dirname(piRequire.resolve('typebox'))); // build/index.mjs -> build -> root
mkdirSync(resolve(root, 'dist/node_modules/typebox'), { recursive: true });
cpSync(join(typeboxRoot, 'build'), resolve(root, 'dist/node_modules/typebox/build'), {
  recursive: true,
});
copyFileSync(
  join(typeboxRoot, 'package.json'),
  resolve(root, 'dist/node_modules/typebox/package.json'),
);

// Rewrite runtime bare-specifier resolves in the bundles so an isolated dist/ (no workspace node_modules) works.
function rewriteReleaseResolves(file) {
  const p = resolve(root, 'dist', file);
  let code = readFileSync(p, 'utf8');
  const before = code;
  // quickjs-wasi wasm: any createRequire(...).resolve("quickjs-wasi/quickjs.wasm")
  code = code.replace(
    /\b(?:createRequire\w*|require\w*)\(import\.meta\.url\)\.resolve\(\s*["']quickjs-wasi\/quickjs\.wasm["']\s*\)/g,
    'require("node:url").fileURLToPath(new URL("./quickjs.wasm", import.meta.url))',
  );
  // typebox (codemode alias resolver) -> shipped copy in dist/node_modules/typebox
  code = code.replace(
    /\b(?:require\w*|createRequire\w*\([^)]*\))\.resolve\(\s*["']typebox["']\s*\)/g,
    'require("node:url").fileURLToPath(new URL("./node_modules/typebox/build/index.mjs", import.meta.url))',
  );
  code = code.replace(
    /\b(?:require\w*|createRequire\w*\([^)]*\))\.resolve\(\s*["']typebox\/compile["']\s*\)/g,
    'require("node:url").fileURLToPath(new URL("./node_modules/typebox/build/compile/index.mjs", import.meta.url))',
  );
  code = code.replace(
    /\b(?:require\w*|createRequire\w*\([^)]*\))\.resolve\(\s*["']typebox\/value["']\s*\)/g,
    'require("node:url").fileURLToPath(new URL("./node_modules/typebox/build/value/index.mjs", import.meta.url))',
  );
  // pi-coding-agent rpc entry + package: point at the sibling bundle / its package.json copy
  // (oar's launch/version resolves these when no command is passed; our server always passes a command,
  // but the release must not carry a broken bare resolve.)
  // Replace import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry") with a sibling file URL string.
  code = code.replaceAll(
    'import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry")',
    'new URL("./pi-rpc-entry.mjs", import.meta.url).href',
  );
  // Replace import.meta.resolve("@earendil-works/pi-coding-agent") (package root, used to read package.json)
  // version.js does: new URL("../package.json", entry) so point entry at a fake dist/index.js inside a shipped folder.
  code = code.replaceAll(
    'import.meta.resolve("@earendil-works/pi-coding-agent")',
    'new URL("./pi-coding-agent/dist/index.js", import.meta.url).href',
  );
  // cursor sdk: optional native companion; keep the try/catch behavior but drop the bare specifier.
  code = code.replaceAll(
    'import.meta.resolve(SDK_PACKAGE)',
    'new URL("./cursor-sdk-missing/package.json", import.meta.url).href',
  );
  const cursorSdkTemplate =
    'resolve(`' +
    '$' +
    '{SDK_PACKAGE}-$' +
    '{process.platform}-$' +
    '{process.arch}/package.json`)';
  const cursorSdkTemplateFixed =
    'resolve(`./cursor-sdk-$' + '{process.platform}-$' + '{process.arch}/package.json`)';
  code = code.replaceAll(cursorSdkTemplate, cursorSdkTemplateFixed);
  // also catch the literal form
  code = code.replaceAll(
    'resolve("@cursor/sdk-" + process.platform + "-" + process.arch + "/package.json")',
    'resolve("./cursor-sdk-" + process.platform + "-" + process.arch + "/package.json")',
  );
  if (code !== before) writeFileSync(p, code);
}

// ship a minimal pi-coding-agent package.json beside dist for version lookup fallback
// (version.js resolves the package entry then reads ../package.json relative to it)
const piPkg = JSON.parse(readFileSync(join(piCodingAgentDir, 'package.json'), 'utf8'));
mkdirSync(resolve(root, 'dist/pi-coding-agent/dist'), { recursive: true });
writeFileSync(resolve(root, 'dist/pi-coding-agent/dist/index.js'), 'export {};\n');
writeFileSync(
  resolve(root, 'dist/pi-coding-agent/package.json'),
  JSON.stringify({ name: piPkg.name, version: piPkg.version }),
);

for (const file of [
  'index.mjs',
  'pi-rpc-entry.mjs',
  'cairn-oar-mcp-bridge.mjs',
  'rehearse-migrations.mjs',
]) {
  rewriteReleaseResolves(file);
}

function runtimeBareSpecifiers(code) {
  const hits = new Set();
  const add = (spec) => {
    if (
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      spec.startsWith('node:') ||
      spec.startsWith('#')
    )
      return;
    if (spec === 'better-sqlite3') return; // the only carried node_module
    hits.add(spec);
  };
  for (const m of code.matchAll(
    /\b(?:require\w*|createRequire\([^)]*\))\.resolve\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ))
    add(m[1]);
  for (const m of code.matchAll(/\bimport\.meta\.resolve\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) add(m[1]);
  if (
    code.match(/resolve\(\s*["'`]@cursor\/sdk-["'`]\s*\+/) ||
    code.match(/resolve\(\s*`@cursor\/sdk-/)
  ) {
    hits.add('@cursor/sdk-<platform>-<arch>/package.json');
  }
  for (const m of code.matchAll(
    /\bimport\.meta\.resolve\(\s*["'`](@cursor\/sdk[^"'`]*)["'`]\s*\)/g,
  ))
    add(m[1]);
  return [...hits].sort();
}

// A release ships only dist/ and node_modules/better-sqlite3, so no bundle may resolve a bare specifier the release does not carry.
for (const file of [
  'index.mjs',
  'pi-rpc-entry.mjs',
  'cairn-oar-mcp-bridge.mjs',
  'rehearse-migrations.mjs',
]) {
  const bundlePath = resolve(root, 'dist', file);
  assertSelfContainedBundle(bundlePath);
  const code = readFileSync(bundlePath, 'utf8');
  const specs = runtimeBareSpecifiers(code);
  if (specs.length > 0)
    throw new Error(
      `dist/${file} resolves bare specifiers the release does not carry: ${specs.join(', ')}`,
    );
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

// Ship compressed Cairn docs corpus beside dist/index.mjs so packaged servers (desktop local-host,
// npm installs, standalone VPS) answer cairn_docs_search / `cairn docs-search` without a git checkout.
function collectDocsCorpus(repoRoot) {
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith('.mdx'))) {
        files.push(full);
      }
    }
  };
  walk(join(repoRoot, 'docs'));
  walk(join(repoRoot, 'site', 'src', 'content', 'docs'));
  walk(join(repoRoot, 'site', 'public', 'docs'));
  const llmsTxt = join(repoRoot, 'site', 'public', 'llms.txt');
  if (existsSync(llmsTxt)) files.push(llmsTxt);
  return files.map((absPath) => ({
    path: relative(repoRoot, absPath).split('\\').join('/'),
    content: readFileSync(absPath, 'utf8'),
  }));
}

const repoRoot = resolve(root, '../..');
const bundledDocs = collectDocsCorpus(repoRoot);
if (bundledDocs.length === 0) {
  throw new Error(
    `No Cairn documentation files found under ${repoRoot} for dist/cairn-docs.json.gz`,
  );
}
writeFileSync(
  resolve(root, 'dist/cairn-docs.json.gz'),
  gzipSync(Buffer.from(JSON.stringify({ version: 1, documents: bundledDocs }), 'utf8'), {
    level: 9,
  }),
);
