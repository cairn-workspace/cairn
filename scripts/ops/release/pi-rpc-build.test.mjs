import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isJitiStaticLoaderPath,
  isPathInsideDir,
  patchPiCodingAgentSource,
  toPosixPath,
} from '../../../apps/server/pi-rpc-build.mjs';

const WIN_DIST_DIR =
  'D:\\a\\cairn\\cairn\\node_modules\\.pnpm\\@earendil-works+pi-coding-a_3f636e9e004a6295b7f4b5be138329c7\\node_modules\\@earendil-works\\pi-coding-agent\\dist';
const WIN_CHUNKS_DIR = `${WIN_DIST_DIR}\\bundle\\chunks`;
const POSIX_DIST_DIR = '/repo/node_modules/@earendil-works/pi-coding-agent/dist';
const POSIX_CHUNKS_DIR = `${POSIX_DIST_DIR}/bundle/chunks`;
const JITI_LOADER_FILE = 'jiti-loader-abc123.js';
const SAMPLE_PKG = {
  name: '@earendil-works/pi-coding-agent',
  version: '0.12.3',
  piConfig: { name: 'pi' },
};

describe('pi-rpc-build path helpers', () => {
  it('normalizes Windows backslash paths to POSIX paths', () => {
    assert.equal(
      toPosixPath(`${WIN_CHUNKS_DIR}\\jiti-static-loader-xyz789.js`),
      'D:/a/cairn/cairn/node_modules/.pnpm/@earendil-works+pi-coding-a_3f636e9e004a6295b7f4b5be138329c7/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/jiti-static-loader-xyz789.js',
    );
    assert.equal(
      toPosixPath(`${POSIX_CHUNKS_DIR}/jiti-static-loader-xyz789.js`),
      `${POSIX_CHUNKS_DIR}/jiti-static-loader-xyz789.js`,
    );
  });

  it('matches child files inside Windows and POSIX dist dirs without sibling false positives', () => {
    assert.equal(isPathInsideDir(`${WIN_CHUNKS_DIR}\\meta.js`, WIN_DIST_DIR), true);
    assert.equal(isPathInsideDir(`${WIN_CHUNKS_DIR}\\meta.js`, `${WIN_DIST_DIR}\\`), true);
    assert.equal(isPathInsideDir(`${WIN_CHUNKS_DIR}\\meta.js`, `${WIN_DIST_DIR}/`), true);
    assert.equal(isPathInsideDir(`${WIN_DIST_DIR}-other\\meta.js`, WIN_DIST_DIR), false);
    assert.equal(isPathInsideDir(`${POSIX_CHUNKS_DIR}/meta.js`, POSIX_DIST_DIR), true);
    assert.equal(isPathInsideDir(`${POSIX_DIST_DIR}-other/meta.js`, POSIX_DIST_DIR), false);
  });

  it('detects jiti-static-loader files on both Windows and POSIX paths', () => {
    assert.equal(isJitiStaticLoaderPath(`${WIN_CHUNKS_DIR}\\jiti-static-loader-9f8e7d.js`), true);
    assert.equal(isJitiStaticLoaderPath(`${POSIX_CHUNKS_DIR}/jiti-static-loader-9f8e7d.js`), true);
    assert.equal(isJitiStaticLoaderPath(`${WIN_CHUNKS_DIR}\\${JITI_LOADER_FILE}`), false);
    assert.equal(
      isJitiStaticLoaderPath(`${WIN_CHUNKS_DIR}\\jiti-static-loader-9f8e7d.js.map`),
      false,
    );
  });
});

describe('patchPiCodingAgentSource', () => {
  it('rewrites jiti-static-loader on Windows paths', () => {
    const result = patchPiCodingAgentSource({
      filePath: `${WIN_CHUNKS_DIR}\\jiti-static-loader-9f8e7d.js`,
      source: 'export const ignored = true;\n',
      piDistDir: WIN_DIST_DIR,
      chunksDir: WIN_CHUNKS_DIR,
      jitiLoaderFile: JITI_LOADER_FILE,
      piCodingAgentPkg: SAMPLE_PKG,
    });
    assert.deepEqual(result, {
      contents: `export { createJiti } from "./${JITI_LOADER_FILE}";\n`,
      loader: 'js',
      patchedMeta: false,
    });
  });

  it('rewrites jiti-loader babel path on Windows paths', () => {
    const source = [
      'import { createRequire } from "node:module";',
      'const babel = createRequire(import.meta.url)("../dist/babel.cjs");',
      'export { babel };',
    ].join('\r\n');
    const result = patchPiCodingAgentSource({
      filePath: `${WIN_CHUNKS_DIR}\\${JITI_LOADER_FILE}`,
      source,
      piDistDir: WIN_DIST_DIR,
      chunksDir: WIN_CHUNKS_DIR,
      jitiLoaderFile: JITI_LOADER_FILE,
      piCodingAgentPkg: SAMPLE_PKG,
    });
    assert.equal(result?.loader, 'js');
    assert.equal(result?.patchedMeta, false);
    assert.equal(
      result?.contents.includes('createRequire(import.meta.url)("./jiti-babel.cjs")'),
      true,
    );
    assert.equal(result?.contents.includes('../dist/babel.cjs'), false);
  });

  it('rewrites package.json lookup block on Windows paths with CRLF line endings', () => {
    const source = [
      'let pkg;',
      'let startupPackageJsonPath;',
      'const packageJsonPath = getPackageJsonPath();',
      'pkg = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));',
      'startupPackageJsonPath = packageJsonPath;',
      'export const VERSION = pkg.version;',
    ].join('\r\n');
    const result = patchPiCodingAgentSource({
      filePath: `${WIN_DIST_DIR}\\bundle\\chunks\\config-1234.js`,
      source,
      piDistDir: WIN_DIST_DIR,
      chunksDir: WIN_CHUNKS_DIR,
      jitiLoaderFile: JITI_LOADER_FILE,
      piCodingAgentPkg: SAMPLE_PKG,
    });
    assert.equal(result?.loader, 'js');
    assert.equal(result?.patchedMeta, true);
    assert.equal(result?.contents.includes(`pkg = ${JSON.stringify(SAMPLE_PKG)};`), true);
    assert.equal(result?.contents.includes('getPackageJsonPath()'), false);
    assert.equal(result?.contents.includes('export const VERSION = pkg.version;'), true);
  });

  it('rewrites package.json lookup block on POSIX paths with LF line endings', () => {
    const source = [
      'let pkg;',
      'var packageJsonPath = getPackageJsonPath();',
      'pkg = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))),',
      'startupPackageJsonPath = packageJsonPath',
    ].join('\n');
    const result = patchPiCodingAgentSource({
      filePath: `${POSIX_DIST_DIR}/bundle/chunks/config-1234.js`,
      source,
      piDistDir: POSIX_DIST_DIR,
      chunksDir: POSIX_CHUNKS_DIR,
      jitiLoaderFile: JITI_LOADER_FILE,
      piCodingAgentPkg: SAMPLE_PKG,
    });
    assert.equal(result?.patchedMeta, true);
    assert.equal(result?.contents.includes(`pkg = ${JSON.stringify(SAMPLE_PKG)};`), true);
  });

  it('returns null for files outside piDistDir or unmatched files inside piDistDir', () => {
    assert.equal(
      patchPiCodingAgentSource({
        filePath: 'D:\\a\\cairn\\cairn\\node_modules\\other\\index.js',
        source:
          'const packageJsonPath = getPackageJsonPath(); pkg = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))); startupPackageJsonPath = packageJsonPath;',
        piDistDir: WIN_DIST_DIR,
        chunksDir: WIN_CHUNKS_DIR,
        jitiLoaderFile: JITI_LOADER_FILE,
        piCodingAgentPkg: SAMPLE_PKG,
      }),
      null,
    );
    assert.equal(
      patchPiCodingAgentSource({
        filePath: `${WIN_CHUNKS_DIR}\\unrelated.js`,
        source: 'export const noop = () => {};\n',
        piDistDir: WIN_DIST_DIR,
        chunksDir: WIN_CHUNKS_DIR,
        jitiLoaderFile: JITI_LOADER_FILE,
        piCodingAgentPkg: SAMPLE_PKG,
      }),
      null,
    );
  });
});
