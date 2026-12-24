import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const TS_UMD_HEADER_RE =
  /^\(function\s*\(\s*factory\s*\)\s*\{\s*if\s*\(\s*typeof\s+module\s*===\s*["']object["']\s*&&\s*typeof\s+module\.exports\s*===\s*["']object["']\s*\)\s*\{\s*var\s+(\w+)\s*=\s*factory\(\s*require\s*,\s*exports\s*\)\s*;\s*if\s*\(\s*\1\s*!==\s*(?:undefined|void\s+0)\s*\)\s*module\.exports\s*=\s*\1\s*;\s*\}\s*else\s+if\s*\(\s*typeof\s+define\s*===\s*["']function["']\s*&&\s*define\.amd\s*\)\s*\{\s*define\(\s*\[[^\]]*\]\s*,\s*factory\s*\)\s*;\s*\}\s*\}\)\(\s*function\s*\(\s*require\s*,\s*exports\s*\)\s*\{/;

const JITI_LIB_ENTRY_RE = /\/jiti\/lib\/jiti\.mjs$/;
const JITI_BABEL_REQUIRE_RE =
  /createRequire\(import\.meta\.url\)\(\s*["']\.\.\/dist\/babel\.cjs["']\s*\)/g;

const UMD_RUNTIME_REQUIRE_RE = /\bfactory\(\s*__require\b/;
const RELATIVE_RUNTIME_REQUIRE_RE =
  /\b(?:createRequire\w*\([^)]*\)|__require|require\w*)\(\s*["'](\.[^"']+)["']\s*\)/g;

const CJS_CANDIDATE_SUFFIXES = [
  '',
  '.js',
  '.cjs',
  '.mjs',
  '.json',
  '.node',
  '/index.js',
  '/index.cjs',
  '/index.mjs',
  '/index.json',
];

function toPosixPath(filePath) {
  return filePath.replaceAll('\\', '/');
}

function isExistingFile(filePath) {
  if (!existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function skipLeadingTrivia(source) {
  let i = source.startsWith('\uFEFF') ? 1 : 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function relativeModuleExists(bundleDir, specifier) {
  for (const suffix of CJS_CANDIDATE_SUFFIXES) {
    if (isExistingFile(resolve(bundleDir, `${specifier}${suffix}`))) {
      return true;
    }
  }
  return false;
}

export function unwrapTypeScriptUmd(source) {
  if (!source.includes('factory(') || !source.includes('exports')) return null;
  const start = skipLeadingTrivia(source);
  if (start < 0 || source[start] !== '(') return null;
  const match = TS_UMD_HEADER_RE.exec(source.slice(start));
  if (!match) return null;
  const [, resultVar] = match;
  const replacement = [
    `${source.slice(0, start)}(function (factory) {`,
    '    if (typeof module === "object" && typeof module.exports === "object") {',
    `        var ${resultVar} = factory(exports);`,
    `        if (${resultVar} !== undefined) module.exports = ${resultVar};`,
    '    }',
    '})(function (exports) {',
  ].join('\n');
  return replacement + source.slice(start + match[0].length);
}

export function patchJitiBabelRequire(filePath, source, jitiBabelFile = './jiti-babel.cjs') {
  if (!JITI_LIB_ENTRY_RE.test(toPosixPath(filePath))) return null;
  const patched = source.replace(
    JITI_BABEL_REQUIRE_RE,
    `createRequire(import.meta.url)(${JSON.stringify(jitiBabelFile)})`,
  );
  return patched === source ? null : patched;
}

export function createBundlerCompatPlugin({ jitiBabelFile = './jiti-babel.cjs' } = {}) {
  return {
    name: 'cairn-bundler-compat',
    setup(b) {
      b.onLoad({ filter: /\.(?:[cm]?js)$/, namespace: 'file' }, (args) => {
        if (!isExistingFile(args.path)) return null;
        const source = readFileSync(args.path, 'utf8');
        const patchedJiti = patchJitiBabelRequire(args.path, source, jitiBabelFile);
        if (patchedJiti !== null) {
          return { contents: patchedJiti, loader: 'js' };
        }
        const unwrappedUmd = unwrapTypeScriptUmd(source);
        if (unwrappedUmd !== null) {
          return { contents: unwrappedUmd, loader: 'js' };
        }
        return null;
      });
    },
  };
}

export function findBundleIntegrityIssues(bundlePath, code = readFileSync(bundlePath, 'utf8')) {
  const bundleDir = dirname(resolve(bundlePath));
  const issues = [];
  const lines = code.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (UMD_RUNTIME_REQUIRE_RE.test(line)) {
      issues.push({
        kind: 'umd-runtime-require',
        line: i + 1,
        specifier: null,
        text: line.trim(),
      });
    }
    for (const match of line.matchAll(RELATIVE_RUNTIME_REQUIRE_RE)) {
      const specifier = match[1];
      if (!relativeModuleExists(bundleDir, specifier)) {
        issues.push({
          kind: 'missing-relative-require',
          line: i + 1,
          specifier,
          text: line.trim(),
        });
      }
    }
  }

  return issues;
}

export function assertSelfContainedBundle(bundlePath) {
  const issues = findBundleIntegrityIssues(bundlePath);
  if (issues.length === 0) return;
  const details = issues
    .slice(0, 12)
    .map((issue) =>
      issue.specifier
        ? `  line ${issue.line}: [${issue.kind}] ${issue.specifier} (${issue.text})`
        : `  line ${issue.line}: [${issue.kind}] (${issue.text})`,
    )
    .join('\n');
  throw new Error(
    `Bundle ${bundlePath} has ${issues.length} unresolved runtime require issue(s):\n${details}`,
  );
}
