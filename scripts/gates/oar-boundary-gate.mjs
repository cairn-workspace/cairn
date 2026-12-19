#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SCAN_ROOTS = ['apps', 'packages', 'scripts'];
const ALLOWED_ADAPTER_PREFIXES = ['packages/oar-runtime/src/'];

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'test-results',
  'playwright-report',
  '.vite',
  '.turbo',
  '.git',
  '.claude',
  'drizzle',
]);

const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE_RE = /(?:^|\/)(?:test|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const HARNESS_BINARIES = [
  'claude',
  'codex',
  'opencode',
  'devin',
  'antigravity',
  'agy',
  'cursor',
  'cursor-agent',
  'kimi',
  'kimi-code',
  'grok',
  'qwen',
  'qoder',
  'codebuddy',
  'factory',
  'droid',
  'bottega',
  'dsh',
  'pi-coding-agent',
];

const HARNESS_HOME_DIRS = [
  '.claude',
  '.codex',
  '.gemini',
  '.opencode',
  '.devin',
  '.antigravity',
  '.kimi',
  '.kimi-code',
  '.grok',
  '.qwen',
  '.qoder',
  '.codebuddy',
  '.factory',
  '.bottega',
  '.dsh',
];

const HARNESS_SPAWN_RE = new RegExp(
  `\\b(?:spawn|execFile|execSync|spawnSync|execFileSync|exec)\\s*\\(\\s*['"\`](?:[^'"\`]*/)?(${HARNESS_BINARIES.join('|')})(?:\\.(?:exe|cmd))?['"\`]`,
  'g',
);

const HARNESS_HOME_LITERAL_RE = new RegExp(
  `['"\`](?:~|\\$\\{?HOME\\}?|/[^'"\`]*)?/?(${HARNESS_HOME_DIRS.map((d) => d.replace('.', '\\.')).join('|')})(?:/[^'"\`]*)?['"\`]`,
  'g',
);

const EXCLUDED_FILES = new Set([
  'scripts/gates/oar-boundary-gate.mjs',
  'apps/web/vite.config.ts',
  'packages/shared/src/antigravity-local.ts',
]);

function toPosix(rel) {
  return rel.replaceAll('\\', '/');
}

function isAllowedAdapterFile(relPosix) {
  return ALLOWED_ADAPTER_PREFIXES.some((prefix) => relPosix.startsWith(prefix));
}

function isExcludedFile(relPosix) {
  if (EXCLUDED_FILES.has(relPosix)) return true;
  if (relPosix.startsWith('packages/shared/src/i18n/')) return true;
  if (TEST_FILE_RE.test(relPosix)) return true;
  return false;
}

function walkFiles(dir, rootDir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, out);
      continue;
    }
    if (!entry.isFile() || !SOURCE_EXT_RE.test(entry.name)) continue;
    const relPosix = toPosix(relative(rootDir, full));
    if (isAllowedAdapterFile(relPosix) || isExcludedFile(relPosix)) continue;
    out.push({ full, relPosix });
  }
}

function isCairnRepoDotClaude(relPosix, matchText) {
  if (!relPosix.startsWith('scripts/')) return false;
  return /['"`]\.claude['"`]|verify-cairn|verify-run|worktrees|settings\.json/.test(matchText);
}

function isCommentLine(line) {
  const trimmed = line.trimStart();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

export function scanOarBoundary(rootDir) {
  const files = [];
  for (const sub of SCAN_ROOTS) {
    walkFiles(join(rootDir, sub), rootDir, files);
  }
  const violations = [];

  for (const { full, relPosix } of files) {
    const content = readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (isCommentLine(line)) continue;

      for (const m of line.matchAll(HARNESS_SPAWN_RE)) {
        violations.push({
          rule: 'harness_binary_spawn',
          file: relPosix,
          line: idx + 1,
          match: m[0],
          detail: `Direct harness binary spawn (${m[1]}) outside packages/oar-runtime/src/`,
        });
      }

      for (const m of line.matchAll(HARNESS_HOME_LITERAL_RE)) {
        if (isCairnRepoDotClaude(relPosix, line)) continue;
        if (/refusing to |add it to ~/.test(line)) continue;
        violations.push({
          rule: 'harness_home_path',
          file: relPosix,
          line: idx + 1,
          match: m[0],
          detail: `Direct harness home path (${m[1]}) outside packages/oar-runtime/src/`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    root: rootDir,
    scannedFiles: files.length,
    violations,
  };
}

function parseArgs(argv) {
  let root = resolve(import.meta.dirname, '../..');
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) {
      root = resolve(argv[++i]);
    } else if (a === '--json') {
      json = true;
    }
  }
  return { root, json };
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('oar-boundary-gate.mjs')
) {
  const { root, json } = parseArgs(process.argv.slice(2));
  const result = scanOarBoundary(root);
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`[oar-boundary-gate] PASS (${result.scannedFiles} files scanned, 0 violations)`);
  } else {
    console.error(`[oar-boundary-gate] FAIL (${result.violations.length} violation(s)):`);
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.detail} -> ${v.match}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
