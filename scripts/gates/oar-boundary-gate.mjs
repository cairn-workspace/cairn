#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { GATE_JS_TS_EXT_RE, GATE_SKIP_DIRS } from '../lib/gate-scope.mjs';

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..');
const HARNESS_CATALOG_REL = 'packages/shared/src/contracts/oar-harnesses.ts';
const SCAN_ROOTS = ['apps', 'packages', 'scripts'];
const ALLOWED_ADAPTER_PREFIXES = ['packages/oar-runtime/src/'];

const SKIP_DIRS = new Set([...GATE_SKIP_DIRS, 'drizzle']);
const SOURCE_EXT_RE = GATE_JS_TS_EXT_RE;
const TEST_FILE_RE = /(?:^|\/)(?:test|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const EXTRA_HARNESS_BINARIES = [
  'agy',
  'cursor',
  'cursor-agent',
  'kimi-code',
  'qoder',
  'factory',
  'bottega',
  'pi-coding-agent',
];

export const HARNESS_HOME_DIRS = [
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

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractCatalogCliCommands(sourceText) {
  const catalogStart = sourceText.indexOf('export const OAR_HARNESS_CATALOG');
  if (catalogStart === -1) return [];
  const catalogEnd = sourceText.indexOf(
    'export function nativeInstructionFilesForHarness',
    catalogStart,
  );
  const block =
    catalogEnd === -1 ? sourceText.slice(catalogStart) : sourceText.slice(catalogStart, catalogEnd);
  const commands = [];
  const seen = new Set();
  for (const match of block.matchAll(/\bcliCommand:\s*['"]([^'"]+)['"]/g)) {
    const cmd = match[1].trim();
    if (cmd && !seen.has(cmd)) {
      seen.add(cmd);
      commands.push(cmd);
    }
  }
  return commands;
}

export function resolveHarnessBinaries(rootDir = DEFAULT_REPO_ROOT) {
  const catalogPath = join(rootDir, HARNESS_CATALOG_REL);
  const fallbackPath = join(DEFAULT_REPO_ROOT, HARNESS_CATALOG_REL);
  const sourcePath = existsSync(catalogPath) ? catalogPath : fallbackPath;
  const catalogCommands = existsSync(sourcePath)
    ? extractCatalogCliCommands(readFileSync(sourcePath, 'utf8'))
    : [];
  const seen = new Set();
  const merged = [];
  for (const cmd of [...catalogCommands, ...EXTRA_HARNESS_BINARIES]) {
    if (!seen.has(cmd)) {
      seen.add(cmd);
      merged.push(cmd);
    }
  }
  return merged;
}

export const HARNESS_BINARIES = Object.freeze(resolveHarnessBinaries(DEFAULT_REPO_ROOT));

function buildHarnessSpawnRe(binaries) {
  return new RegExp(
    `\\b(?:spawn|execFile|execSync|spawnSync|execFileSync|exec)\\s*\\(\\s*['"\`](?:[^'"\`]*/)?(${binaries.map(escapeRegex).join('|')})(?:\\.(?:exe|cmd))?['"\`]`,
    'g',
  );
}

const HARNESS_HOME_LITERAL_RE = new RegExp(
  `['"\`](?:~|\\$\\{?HOME\\}?|/[^'"\`]*)?/?(${HARNESS_HOME_DIRS.map((d) => d.replace('.', '\\.')).join('|')})(?:/[^'"\`]*)?['"\`]`,
  'g',
);

const CUT_IN_IMPORT_OR_CALL_RE = /(?:['"`][^'"`]*cut-in(?:\.js)?['"`]|\bcutIn\s*\()/g;
const ABORT_CALL_RE = /\b([A-Za-z_$][\w$.]*)\.abort\s*\(/;
const TOP_LEVEL_DECL_RE = /^(?:export\s+)?(?:async\s+)?(?:function|class)\b/;
const CUT_IN_WINDOW_LINES = 15;
const DUPLICATE_RUNTIME_CLIENT_DECL_RE = /\bfunction\s+createOarRuntimeClient\s*\(/g;
const SPLIT_COORDINATOR_MODEL_ALLOWLIST_RE =
  /\b(?:const|let|var)\s+COORDINATOR_(?:MODEL_ALLOWLIST|ALLOWED_MODELS|SUPPORTED_MODELS|MODELS)\b/g;
const COORDINATOR_RUNTIME_FILE_RE =
  /^apps\/server\/src\/(?:services|runtime)\/coordinator\/oar-coordinator-runtime\.ts$/;

const EXCLUDED_FILES = new Set([
  'scripts/gates/oar-boundary-gate.mjs',
  'packages/shared/src/models/antigravity-local.ts',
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
  return /['"`]\.claude['"`]|verify-cairn|verify-run|verify-evidence|worktrees|settings\.json/.test(
    matchText,
  );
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
  const harnessSpawnRe = buildHarnessSpawnRe(resolveHarnessBinaries(rootDir));
  const violations = [];

  for (const { full, relPosix } of files) {
    const content = readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (isCommentLine(line)) continue;

      for (const m of line.matchAll(harnessSpawnRe)) {
        violations.push({
          rule: 'harness_binary_spawn',
          file: relPosix,
          line: idx + 1,
          match: m[0],
          detail: `Direct harness binary spawn (${m[1]}) outside packages/oar-runtime/src/`,
        });
      }

      for (const m of line.matchAll(CUT_IN_IMPORT_OR_CALL_RE)) {
        violations.push({
          rule: 'adhoc_cut_in_wrapper',
          file: relPosix,
          line: idx + 1,
          match: m[0],
          detail:
            'Ad-hoc cutIn/cut-in usage outside packages/oar-runtime/src/; route via native session.deliver(text, { when: "interrupt" })',
        });
      }

      const abortMatch = ABORT_CALL_RE.exec(line);
      if (abortMatch) {
        const receiver = escapeRegex(abortMatch[1]);
        const deliverRe = new RegExp(`\\b${receiver}\\.deliver\\s*\\(`);
        for (
          let look = idx + 1;
          look < Math.min(lines.length, idx + 1 + CUT_IN_WINDOW_LINES);
          look += 1
        ) {
          const nextLine = lines[look];
          if (isCommentLine(nextLine)) continue;
          if (TOP_LEVEL_DECL_RE.test(nextLine.trimStart())) break;
          if (deliverRe.test(nextLine)) {
            violations.push({
              rule: 'adhoc_cut_in_wrapper',
              file: relPosix,
              line: idx + 1,
              match: `${abortMatch[1]}.abort() + ${abortMatch[1]}.deliver()`,
              detail:
                'Ad-hoc abort()+deliver() cut-in wrapper outside packages/oar-runtime/src/; use native session.deliver(text, { when: "interrupt" })',
            });
            break;
          }
        }
      }

      for (const m of line.matchAll(DUPLICATE_RUNTIME_CLIENT_DECL_RE)) {
        violations.push({
          rule: 'duplicate_runtime_client_factory',
          file: relPosix,
          line: idx + 1,
          match: m[0],
          detail:
            'Duplicate createOarRuntimeClient wrapper outside packages/oar-runtime/src/; reuse createOarRuntimeClientFor from @cairn/oar-runtime',
        });
      }

      for (const m of line.matchAll(SPLIT_COORDINATOR_MODEL_ALLOWLIST_RE)) {
        violations.push({
          rule: 'coordinator_split_model_allowlist',
          file: relPosix,
          line: idx + 1,
          match: m[0],
          detail:
            'Coordinator-only model allowlist outside the unified model/account catalog; share the single catalog across Coordinator and Worker',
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
    if (COORDINATOR_RUNTIME_FILE_RE.test(relPosix)) {
      if (!/\bcreateOarRuntimeClientFor\b/.test(content)) {
        violations.push({
          rule: 'coordinator_shared_runtime_factory',
          file: relPosix,
          line: 1,
          match: 'createOarRuntimeClientFor',
          detail:
            'Coordinator runtime must construct OarRuntimeClient via createOarRuntimeClientFor from @cairn/oar-runtime',
        });
      }
      if (!/\bopenOarRuntimeSession\b/.test(content)) {
        violations.push({
          rule: 'coordinator_shared_runtime_factory',
          file: relPosix,
          line: 1,
          match: 'openOarRuntimeSession',
          detail:
            'Coordinator runtime must open sessions via openOarRuntimeSession from @cairn/oar-runtime',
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
    console.error(
      `[oar-boundary-gate] Route all harness and ACP integrations through packages/oar-runtime/ and apps/daemon/src/engine/oar/ instead of spawning or importing provider harnesses directly (see AGENTS.md; re-run \`node scripts/gates/oar-boundary-gate.mjs\`).`,
    );
  }
  process.exit(result.ok ? 0 : 1);
}
