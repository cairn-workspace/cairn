#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluateGateScope, resolveRepoGateMin } from '../lib/gate-scope.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const SCAN_ROOTS = ['apps', 'packages'];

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
const TEST_FILE_RE = /(?:^|\/)(?:test|__tests__|e2e|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

export const MAGIC_CONSTANT_RULES = Object.freeze([
  Object.freeze({
    id: 'git_ref_literal',
    pattern: /['"`]refs\/cairn\/wip\/[^'"`]*['"`]/g,
    allowedFiles: new Set(['packages/shared/src/brand.ts', 'packages/shared/src/git-refs.ts']),
    detail:
      'Use WIP_REF_PREFIX / conversationWipRef from @cairn/shared instead of a bare git ref literal',
  }),
  Object.freeze({
    id: 'cairn_header_literal',
    pattern: /['"`](?:x-cairn-owner-channel|x-cairn-computer-ack)['"`]/g,
    allowedFiles: new Set([
      'packages/shared/src/brand.ts',
      'packages/shared/src/protocol/computer.ts',
      'packages/shared/src/protocol/headers.ts',
    ]),
    detail:
      'Import consolidated x-cairn-* header constants from @cairn/shared instead of a bare literal',
  }),
  Object.freeze({
    id: 'protocol_prefix_literal',
    pattern:
      /['"`](?:cairn\/conv-|cairn-owner-channel-ready|cairn-page-capture|cairn-page-capture-result)['"`]/g,
    allowedFiles: new Set([
      'packages/shared/src/brand.ts',
      'packages/shared/src/protocol/markers.ts',
    ]),
    detail:
      'Import consolidated protocol prefix/channel constants from @cairn/shared instead of a bare literal',
  }),
  Object.freeze({
    id: 'limit_redeclaration',
    pattern:
      /\bconst\s+(?:MAX_SKILL_DESCRIPTION_CHARS|MAX_SKILL_TOTAL_BYTES|MAX_COMPUTER_SKILL_FILES|MAX_COMPUTER_SKILLS)\s*=/g,
    allowedFiles: new Set([
      'packages/shared/src/records/skill.ts',
      'packages/shared/src/records/global-instructions.ts',
    ]),
    detail:
      'Import shared skill/instruction limit constants from @cairn/shared instead of redeclaring',
  }),
]);

function toPosix(rel) {
  return rel.replaceAll('\\', '/');
}

function isExcludedFile(relPosix) {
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
    if (isExcludedFile(relPosix)) continue;
    out.push({ full, relPosix });
  }
}

function isCommentLine(line) {
  const trimmed = line.trimStart();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

export function scanMagicConstants(rootDir = DEFAULT_REPO_ROOT) {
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

      for (const rule of MAGIC_CONSTANT_RULES) {
        if (rule.allowedFiles.has(relPosix)) continue;
        for (const match of line.matchAll(rule.pattern)) {
          violations.push({
            rule: rule.id,
            file: relPosix,
            line: idx + 1,
            match: match[0],
            detail: rule.detail,
          });
        }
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
  let root = DEFAULT_REPO_ROOT;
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

function main(argv) {
  const { root, json } = parseArgs(argv);
  const result = scanMagicConstants(root);
  const minFiles = resolveRepoGateMin({
    targetDir: root,
    repoRoot: DEFAULT_REPO_ROOT,
    envVar: 'MAGIC_CONSTANTS_MIN_FILES',
    repoMin: 100,
    fixtureMin: 1,
  });
  const scope = evaluateGateScope('magic-constants-gate', result.scannedFiles, minFiles, 'files');

  if (json) {
    console.log(JSON.stringify({ ...result, scope }, null, 2));
  } else {
    console.log(scope.line);
    if (!scope.ok) {
      console.error(scope.error);
      return scope.code;
    }
    if (result.ok) {
      console.log(
        `[magic-constants-gate] PASS (${result.scannedFiles} files scanned, 0 violations)`,
      );
    } else {
      console.error(`[magic-constants-gate] FAIL (${result.violations.length} violation(s)):`);
      for (const v of result.violations) {
        console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.detail} -> ${v.match}`);
      }
    }
  }
  if (!scope.ok) return scope.code;
  return result.ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exit(main(process.argv.slice(2)));
}
