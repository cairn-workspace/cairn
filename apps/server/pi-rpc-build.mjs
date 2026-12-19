import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  assertSelfContainedBundle,
  createBundlerCompatPlugin,
} from '../../scripts/release/esbuild-bundle-guard.mjs';

const JITI_BABEL_FILE = 'jiti-babel.cjs';
const BUILD_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const JITI_STATIC_LOADER_RE = /\/jiti-static-loader-[^/]+\.js$/;
const PACKAGE_JSON_LOOKUP_RE =
  /(?:const|let|var)\s+packageJsonPath\s*=\s*getPackageJsonPath\(\)\s*;\s*pkg\s*=\s*JSON\.parse\(stripBom\(readFileSync\(packageJsonPath,\s*["']utf-8["']\)\)\)\s*[,;]\s*startupPackageJsonPath\s*=\s*packageJsonPath\s*;?/;

export function toPosixPath(filePath) {
  return filePath.replaceAll('\\', '/');
}

export function isPathInsideDir(filePath, dirPath) {
  const normalizedFile = toPosixPath(filePath);
  const normalizedDir = toPosixPath(dirPath).replace(/\/+$/, '');
  if (!normalizedDir) return false;
  return normalizedFile.startsWith(`${normalizedDir}/`);
}

export function isJitiStaticLoaderPath(filePath) {
  return JITI_STATIC_LOADER_RE.test(toPosixPath(filePath));
}

export function patchPiCodingAgentSource({
  filePath,
  source,
  piDistDir,
  chunksDir,
  jitiLoaderFile,
  piCodingAgentPkg,
}) {
  if (!isPathInsideDir(filePath, piDistDir)) return null;

  if (jitiLoaderFile && isJitiStaticLoaderPath(filePath)) {
    return {
      contents: `export { createJiti } from ${JSON.stringify(`./${jitiLoaderFile}`)};\n`,
      loader: 'js',
      patchedMeta: false,
    };
  }

  const normalizedFile = toPosixPath(filePath);
  const normalizedChunksDir = chunksDir ? toPosixPath(chunksDir).replace(/\/+$/, '') : '';
  if (
    jitiLoaderFile &&
    normalizedChunksDir &&
    normalizedFile === `${normalizedChunksDir}/${jitiLoaderFile}`
  ) {
    return {
      contents: source.replace(
        'createRequire(import.meta.url)("../dist/babel.cjs")',
        `createRequire(import.meta.url)(${JSON.stringify(`./${JITI_BABEL_FILE}`)})`,
      ),
      loader: 'js',
      patchedMeta: false,
    };
  }

  if (!PACKAGE_JSON_LOOKUP_RE.test(source)) return null;

  const embeddedMeta = JSON.stringify({
    name: piCodingAgentPkg.name,
    version: piCodingAgentPkg.version,
    piConfig: piCodingAgentPkg.piConfig ?? null,
  });
  return {
    contents: source.replace(PACKAGE_JSON_LOOKUP_RE, `pkg = ${embeddedMeta};`),
    loader: 'js',
    patchedMeta: true,
  };
}

function jitiBabelSource(piCodingAgentDir) {
  return join(
    dirname(createRequire(join(piCodingAgentDir, 'package.json')).resolve('jiti/package.json')),
    'dist',
    'babel.cjs',
  );
}

export async function buildPiRpcEntry(outfile) {
  const oarPkgDir = dirname(
    dirname(dirname(realpathSync(fileURLToPath(import.meta.resolve('@botiverse/oar/observe'))))),
  );
  const piCodingAgentDir = join(dirname(dirname(oarPkgDir)), '@earendil-works', 'pi-coding-agent');
  const piCodingAgentPkg = JSON.parse(readFileSync(join(piCodingAgentDir, 'package.json'), 'utf8'));
  const piRpcEntry = join(piCodingAgentDir, piCodingAgentPkg.exports['./rpc-entry'].import);

  const piRpcBanner = [
    "import { createRequire as __cairnPiCreateRequire } from 'node:module';",
    'const require = __cairnPiCreateRequire(import.meta.url);',
  ].join('\n');

  const piCodingAgentMetaPlugin = {
    name: 'cairn-pi-coding-agent-meta',
    setup(b) {
      const piDistDir = realpathSync(join(piCodingAgentDir, 'dist'));
      const chunksDir = realpathSync(join(piCodingAgentDir, 'dist', 'bundle', 'chunks'));
      const jitiLoaderFile = readdirSync(chunksDir).find((f) => /^jiti-loader-.*\.js$/.test(f));
      let patchedMeta = false;
      b.onLoad({ filter: /\.js$/ }, (args) => {
        const real = realpathSync(args.path);
        if (!isPathInsideDir(real, piDistDir)) return null;
        const source =
          jitiLoaderFile && isJitiStaticLoaderPath(real) ? '' : readFileSync(args.path, 'utf8');
        const patched = patchPiCodingAgentSource({
          filePath: real,
          source,
          piDistDir,
          chunksDir,
          jitiLoaderFile,
          piCodingAgentPkg,
        });
        if (!patched) return null;
        if (patched.patchedMeta) patchedMeta = true;
        return {
          contents: patched.contents,
          loader: patched.loader,
        };
      });
      b.onEnd(() => {
        if (!patchedMeta) {
          throw new Error(
            `piCodingAgentMetaPlugin: did not match package.json lookup block in ${piDistDir}`,
          );
        }
      });
    },
  };

  await build({
    entryPoints: [piRpcEntry],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: ['better-sqlite3'],
    plugins: [piCodingAgentMetaPlugin, createBundlerCompatPlugin()],
    banner: { js: piRpcBanner },
    sourcemap: false,
    logLevel: 'info',
  });

  // jiti's Babel transform loads at run time beside the bundle: a build-time absolute path points into the build
  // folder, which a runner install or a release no longer has once that folder is gone.
  copyFileSync(jitiBabelSource(piCodingAgentDir), join(dirname(outfile), JITI_BABEL_FILE));
  assertSelfContainedBundle(outfile);
  const bundled = readFileSync(outfile, 'utf8');
  if (bundled.includes(BUILD_ROOT) || bundled.includes(toPosixPath(BUILD_ROOT))) {
    throw new Error(
      `${outfile} embeds the build folder ${BUILD_ROOT}; ship the file beside the bundle instead`,
    );
  }
  execFileSync(process.execPath, ['--check', outfile], { stdio: 'inherit' });
  const bundledPiVersion = execFileSync(process.execPath, [outfile, '--version'], {
    encoding: 'utf8',
  }).trim();
  if (bundledPiVersion !== piCodingAgentPkg.version) {
    throw new Error(
      `bundled pi-rpc-entry.mjs reported version "${bundledPiVersion}" instead of "${piCodingAgentPkg.version}"`,
    );
  }
}
