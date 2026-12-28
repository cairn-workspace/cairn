import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';

const CJK_RE = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const BASELINE_REL = 'scripts/gates/nsh-i18n-baseline.json';

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function extractPlaceholders(text) {
  const found = new Set();
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found].sort();
}

function appSourceFiles(rootDir) {
  const app = join(rootDir, 'apps', 'nsh', 'App.tsx');
  return [
    ...walkSourceFiles(join(rootDir, 'apps', 'nsh', 'src')),
    ...(existsSync(app) ? [app] : []),
  ];
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

/** `t()` run while a module loads keeps the language of that moment. */
export function textsReadAtLoad(file, source) {
  const { program } = parseSync(file, source);
  const lines = [];
  const names = new Set();
  for (const node of program.body) {
    if (node.type !== 'ImportDeclaration' || !/i18n/.test(node.source.value)) continue;
    for (const spec of node.specifiers) {
      if (spec.imported?.name === 't') names.add(spec.local.name);
    }
  }
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (FUNCTIONS.has(node.type)) return;
    if (node.type === 'CallExpression' && names.has(node.callee?.name)) {
      lines.push(source.slice(0, node.start).split('\n').length);
    }
    for (const key in node) visit(node[key]);
  };
  visit(program.body);
  return lines;
}

export function scanNshTextsReadAtLoad(rootDir = process.cwd()) {
  return appSourceFiles(rootDir).flatMap((file) =>
    textsReadAtLoad(file, readFileSync(file, 'utf8')).map(
      (line) => `${relative(rootDir, file).split(sep).join('/')}:${line}`,
    ),
  );
}

export function scanNshHardcodedChinese(rootDir = process.cwd()) {
  const hits = [];
  for (const absPath of appSourceFiles(rootDir)) {
    const rel = relative(rootDir, absPath).split(sep).join('/');
    if (rel.startsWith('apps/nsh/src/i18n/')) {
      continue;
    }
    const content = readFileSync(absPath, 'utf8');
    if (CJK_RE.test(content)) {
      hits.push(rel);
    }
  }
  return hits.sort();
}

export function loadBaselineFiles(rootDir = process.cwd()) {
  const baselinePath = join(rootDir, BASELINE_REL);
  if (!existsSync(baselinePath)) return [];
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  return Array.isArray(parsed.files) ? parsed.files : [];
}

export function validateNshI18nGate({ rootDir = process.cwd(), baselineFiles } = {}) {
  const detectedFiles = scanNshHardcodedChinese(rootDir);
  const baseline = new Set(baselineFiles ?? loadBaselineFiles(rootDir));
  const newViolations = detectedFiles.filter((f) => !baseline.has(f));
  const cleanedFromBaseline = [...baseline].filter((f) => !detectedFiles.includes(f)).sort();
  return {
    ok: newViolations.length === 0,
    detectedFiles,
    newViolations,
    cleanedFromBaseline,
  };
}

function main() {
  const rootDir = process.cwd();
  const update = process.argv.includes('--update-baseline');
  const detected = scanNshHardcodedChinese(rootDir);
  if (update) {
    const payload = {
      issue: 6445,
      note: 'Ratchet baseline of legacy apps/nsh/src files with hardcoded Chinese. Shrink only; never add new files.',
      count: detected.length,
      files: detected,
    };
    writeFileSync(join(rootDir, BASELINE_REL), `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`[nsh-i18n-gate] wrote baseline (${detected.length} files)`);
    return;
  }
  const early = scanNshTextsReadAtLoad(rootDir);
  if (early.length > 0) {
    console.error(
      `[nsh-i18n-gate] FAIL: text read while the module loads does not follow the language; use a getter or a function:\n  - ${early.join('\n  - ')}`,
    );
    process.exit(1);
  }
  const result = validateNshI18nGate({ rootDir });
  if (!result.ok) {
    console.error(
      `[nsh-i18n-gate] FAIL: ${result.newViolations.length} new file(s) with hardcoded Chinese (see apps/nsh/AGENTS.md; re-run \`node scripts/gates/nsh-i18n-gate.mjs\`):\n  - ${result.newViolations.join('\n  - ')}`,
    );
    process.exit(1);
  }
  console.log(
    `[nsh-i18n-gate] PASS (${result.detectedFiles.length} legacy baselined files, 0 new violations)`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
