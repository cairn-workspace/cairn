import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';

const CJK_RE = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const BASELINE_REL = 'scripts/gates/nsh-i18n-baseline.json';

export const ZH_COPY_CONCISENESS_LIMIT = 40;
export const ZH_COPY_HARD_CEILING = 80;
export const ZH_COPY_OVER_LIMIT_RATCHET = 0;

export const FORBIDDEN_ZH_TERMS = Object.freeze([
  { term: '总管', replacement: 'Coordinator' },
  { term: '协调者', replacement: 'Coordinator' },
]);

const CONCISENESS_EXEMPT_KEY_PATTERNS = [
  /^settings\.keywords\./,
  /^scene\./,
  /^automationTemplates\.[^.]+\.prompt$/,
  /^providerChoices\.batch\.placeholder$/,
];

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

export function renderedCopyLength(text) {
  return String(text ?? '').replace(PLACEHOLDER_RE, 'XX').length;
}

export function isConcisenessExemptKey(key) {
  return CONCISENESS_EXEMPT_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function appSourceFiles(rootDir) {
  const app = join(rootDir, 'apps', 'nsh', 'App.tsx');
  return [
    ...walkSourceFiles(join(rootDir, 'apps', 'nsh', 'src')),
    ...(existsSync(app) ? [app] : []),
  ];
}

function extractStringPropertiesFromSource(file, source) {
  const { program } = parseSync(file, source);
  const entries = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node.type === 'Property' || node.type === 'ObjectProperty') {
      const key =
        node.key?.type === 'Literal' && typeof node.key.value === 'string'
          ? node.key.value
          : node.key?.type === 'Identifier'
            ? node.key.name
            : null;
      if (key) {
        if (node.value?.type === 'Literal' && typeof node.value.value === 'string') {
          entries.push({ key, value: node.value.value });
        } else if (
          node.value?.type === 'TemplateLiteral' &&
          Array.isArray(node.value.expressions) &&
          node.value.expressions.length === 0
        ) {
          const cooked = node.value.quasis.map((q) => q.value?.cooked ?? '').join('');
          entries.push({ key, value: cooked });
        }
      }
    }
    for (const prop in node) visit(node[prop]);
  };
  visit(program.body);
  return entries;
}

function zhLocaleFiles(rootDir) {
  const zhDir = join(rootDir, 'apps', 'nsh', 'src', 'i18n', 'zh-CN');
  if (!existsSync(zhDir)) return [];
  return readdirSync(zhDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts'),
    )
    .map((entry) => join(zhDir, entry.name))
    .sort();
}

export function scanNshForbiddenTerms(rootDir = process.cwd()) {
  const files = [...zhLocaleFiles(rootDir)];
  const traceFile = join(rootDir, 'apps', 'nsh', 'src', 'i18n', 'trace.ts');
  if (existsSync(traceFile)) files.push(traceFile);
  const violations = [];
  for (const absPath of files) {
    const rel = relative(rootDir, absPath).split(sep).join('/');
    const entries = extractStringPropertiesFromSource(absPath, readFileSync(absPath, 'utf8'));
    for (const { key, value } of entries) {
      for (const { term, replacement } of FORBIDDEN_ZH_TERMS) {
        if (value.includes(term)) {
          violations.push({ file: rel, key, term, replacement, value });
        }
      }
    }
  }
  return violations;
}

export function scanNshCopyConciseness(
  rootDir = process.cwd(),
  {
    maxChars = ZH_COPY_CONCISENESS_LIMIT,
    hardCeiling = ZH_COPY_HARD_CEILING,
    ratchetCeiling = ZH_COPY_OVER_LIMIT_RATCHET,
  } = {},
) {
  const overLimit = [];
  const overCeiling = [];
  let totalChecked = 0;
  for (const absPath of zhLocaleFiles(rootDir)) {
    const rel = relative(rootDir, absPath).split(sep).join('/');
    const entries = extractStringPropertiesFromSource(absPath, readFileSync(absPath, 'utf8'));
    for (const { key, value } of entries) {
      if (isConcisenessExemptKey(key)) continue;
      totalChecked += 1;
      const len = renderedCopyLength(value);
      if (len > hardCeiling) {
        overCeiling.push({ file: rel, key, length: len, value });
      }
      if (len > maxChars) {
        overLimit.push({ file: rel, key, length: len, value });
      }
    }
  }
  overLimit.sort((a, b) => b.length - a.length || a.key.localeCompare(b.key));
  overCeiling.sort((a, b) => b.length - a.length || a.key.localeCompare(b.key));
  return {
    ok: overCeiling.length === 0 && overLimit.length <= ratchetCeiling,
    totalChecked,
    maxChars,
    hardCeiling,
    ratchetCeiling,
    overLimit,
    overCeiling,
  };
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
  const forbiddenTerms = scanNshForbiddenTerms(rootDir);
  const conciseness = scanNshCopyConciseness(rootDir);
  return {
    ok: newViolations.length === 0 && forbiddenTerms.length === 0 && conciseness.ok,
    detectedFiles,
    newViolations,
    cleanedFromBaseline,
    forbiddenTerms,
    conciseness,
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
  if (result.newViolations.length > 0) {
    console.error(
      `[nsh-i18n-gate] FAIL: ${result.newViolations.length} new file(s) with hardcoded Chinese. Move user-facing strings into apps/nsh/src/i18n/{en-US,zh-CN}/ via t() (see AGENTS.md; re-run \`node scripts/gates/nsh-i18n-gate.mjs\`):\n  - ${result.newViolations.join('\n  - ')}`,
    );
    process.exit(1);
  }
  if (result.forbiddenTerms.length > 0) {
    console.error(
      `[nsh-i18n-gate] FAIL: ${result.forbiddenTerms.length} forbidden translated proper noun(s). Keep canonical product/tool proper nouns untranslated in i18n catalogs (see AGENTS.md):\n  - ${result.forbiddenTerms.map((v) => `${v.file} ${v.key}: "${v.term}" -> use "${v.replacement}"`).join('\n  - ')}`,
    );
    process.exit(1);
  }
  if (!result.conciseness.ok) {
    console.error(
      `[nsh-i18n-gate] FAIL: zh-CN copy conciseness ratchet exceeded (over ${result.conciseness.maxChars} chars: ${result.conciseness.overLimit.length}/${result.conciseness.ratchetCeiling}; over ${result.conciseness.hardCeiling} ceiling: ${result.conciseness.overCeiling.length}. Shorten zh-CN UI labels to stay within the conciseness budget; see AGENTS.md):\n  - ${result.conciseness.overLimit.map((v) => `${v.file} ${v.key} (${v.length} chars): ${v.value}`).join('\n  - ')}`,
    );
    process.exit(1);
  }
  console.log(
    `[nsh-i18n-gate] PASS (${result.detectedFiles.length} legacy baselined files, 0 new violations, 0 forbidden terms, ${result.conciseness.overLimit.length}/${result.conciseness.ratchetCeiling} over-${result.conciseness.maxChars} keys)`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
