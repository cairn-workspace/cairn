import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const JITI_BABEL_FILE = 'jiti-babel.cjs';
const BUILD_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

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
      const piDistDir = `${realpathSync(join(piCodingAgentDir, 'dist'))}/`;
      const chunksDir = realpathSync(join(piCodingAgentDir, 'dist', 'bundle', 'chunks'));
      const jitiLoaderFile = readdirSync(chunksDir).find((f) => /^jiti-loader-.*\.js$/.test(f));
      let patchedMeta = false;
      b.onLoad({ filter: /\.js$/ }, (args) => {
        const real = realpathSync(args.path);
        if (!real.startsWith(piDistDir)) return null;
        if (jitiLoaderFile && /\/jiti-static-loader-[^/]+\.js$/.test(real)) {
          return {
            contents: `export { createJiti } from ${JSON.stringify(`./${jitiLoaderFile}`)};\n`,
            loader: 'js',
          };
        }
        const source = readFileSync(args.path, 'utf8');
        if (jitiLoaderFile && real === join(chunksDir, jitiLoaderFile)) {
          return {
            contents: source.replace(
              'createRequire(import.meta.url)("../dist/babel.cjs")',
              `createRequire(import.meta.url)(${JSON.stringify(`./${JITI_BABEL_FILE}`)})`,
            ),
            loader: 'js',
          };
        }
        const target =
          /(?:const|let|var)\s+packageJsonPath\s*=\s*getPackageJsonPath\(\);\s*pkg\s*=\s*JSON\.parse\(stripBom\(readFileSync\(packageJsonPath,\s*"utf-8"\)\)\)[,;]\s*startupPackageJsonPath\s*=\s*packageJsonPath\s*;?/;
        if (!target.test(source)) return null;
        patchedMeta = true;
        const embeddedMeta = JSON.stringify({
          name: piCodingAgentPkg.name,
          version: piCodingAgentPkg.version,
          piConfig: piCodingAgentPkg.piConfig ?? null,
        });
        return {
          contents: source.replace(target, `pkg = ${embeddedMeta};`),
          loader: 'js',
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
    plugins: [piCodingAgentMetaPlugin],
    banner: { js: piRpcBanner },
    sourcemap: false,
    logLevel: 'info',
  });

  // jiti's Babel transform loads at run time beside the bundle: a build-time absolute path points into the build
  // folder, which a runner install or a release no longer has once that folder is gone.
  copyFileSync(jitiBabelSource(piCodingAgentDir), join(dirname(outfile), JITI_BABEL_FILE));
  const bundled = readFileSync(outfile, 'utf8');
  if (bundled.includes(BUILD_ROOT)) {
    throw new Error(`${outfile} embeds the build folder ${BUILD_ROOT}; ship the file beside the bundle instead`);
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
