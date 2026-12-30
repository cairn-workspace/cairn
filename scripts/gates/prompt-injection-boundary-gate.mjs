#!/usr/bin/env node
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const SCAN_ROOTS = ['apps/server/src', 'packages'];
const EXCLUDED_PREFIXES = ['apps/server/src/prompts/', 'packages/shared/src/prompts/'];
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  'test',
  '__tests__',
  'fixtures',
]);
const ALLOWED_MARKER_FILES = new Set(['prompt-markers.ts', 'prompt-protocol-markers.ts']);
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|js|mjs)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/;

const RULE_A_DECL_RE = /\bconst\s+([A-Z0-9_]*(?:SYSTEM_PROMPT[A-Z0-9_]*|_PROMPT))\s*=/;
const RULE_A_ALLOWED_IDENT_RE =
  /^(?:MAX_[A-Z0-9_]*_IN_PROMPT|[A-Z0-9_]*_PROMPT_MAX_[A-Z0-9_]*|[A-Z0-9_]*_PROMPT_RE)$/;

const RULE_B_PROP_RE = /\b(systemPrompt|appendSystemPrompt)\s*:\s*(.*)$/;
const RULE_B_NON_ASSIGN_PREFIX_RE =
  /(?:^\s*readonly\s+|\b(?:const|let|var)\s+(?:systemPrompt|appendSystemPrompt)\s*:|\(\s*(?:systemPrompt|appendSystemPrompt)\s*:|\b(?:interface|type)\b)/;
const RULE_B_TYPE_OR_SCHEMA_RHS_RE =
  /^(?:string|number|boolean|unknown|null|undefined|z\b|capabilityStateSchema\b|runAppendSystemPromptMetaSchema\b)/;

export const RULE_B_ALLOWLIST = new Set([
  'apps/server/src/runtime/btw/btw-side-question.ts',
  'apps/server/src/services/coordinator/coordinator-oneshot.ts',
  'apps/server/src/services/oar/oar-control-plane-hooks.ts',
  'apps/server/src/services/oar/run-trace.ts',
  'apps/server/src/services/oar/worker-dispatch-event-plan.ts',
  'apps/server/src/services/coordinator/oar-coordinator-runtime.ts',
  'apps/server/src/services/coordinator/oar-coordinator-supervisor/session-lifecycle.ts',
  'packages/oar-runtime/src/engine/session-options.ts',
  'packages/oar-runtime/src/harnesses/acp/oar-client.ts',
]);

function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

function walkSourceFiles(rootDir, dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(rootDir, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (
      !SOURCE_EXT_RE.test(entry.name) ||
      entry.name.endsWith('.d.ts') ||
      TEST_FILE_RE.test(entry.name)
    ) {
      continue;
    }
    const rel = normalizePath(relative(rootDir, full));
    if (EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    out.push(rel);
  }
}

export function evaluatePromptInjectionBoundary(relPath, content, allowlist = RULE_B_ALLOWLIST) {
  const normalized = normalizePath(relPath);
  if (EXCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return [];
  }
  const violations = [];
  const fileBase = basename(normalized);
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

    if (!ALLOWED_MARKER_FILES.has(fileBase)) {
      const ruleAMatch = RULE_A_DECL_RE.exec(line);
      if (ruleAMatch && !RULE_A_ALLOWED_IDENT_RE.test(ruleAMatch[1])) {
        violations.push({
          rule: 'A',
          file: normalized,
          line: i + 1,
          symbol: ruleAMatch[1],
          message: `prompt constant ${ruleAMatch[1]} must live in apps/server/src/prompts/ or packages/shared/src/prompts/`,
        });
      }
    }

    if (!allowlist.has(normalized)) {
      const ruleBMatch = RULE_B_PROP_RE.exec(line);
      if (ruleBMatch) {
        const rhs = ruleBMatch[2].trim();
        const isParamOrDecl =
          RULE_B_NON_ASSIGN_PREFIX_RE.test(line) ||
          RULE_B_TYPE_OR_SCHEMA_RHS_RE.test(rhs) ||
          (/^[A-Za-z0-9_<>|[\]\s]+(?:;|\)|,?\s*$)/.test(rhs) && /^[A-Z]/.test(rhs));
        if (!isParamOrDecl) {
          violations.push({
            rule: 'B',
            file: normalized,
            line: i + 1,
            symbol: ruleBMatch[1],
            message: `${ruleBMatch[1]} object-property assignment is outside the approved forwarding allowlist`,
          });
        }
      }
    }
  }
  return violations;
}

export function scanPromptInjectionBoundary(rootDir = DEFAULT_ROOT, allowlist = RULE_B_ALLOWLIST) {
  const files = [];
  for (const scanRoot of SCAN_ROOTS) {
    walkSourceFiles(rootDir, join(rootDir, scanRoot), files);
  }
  files.sort();
  const violations = [];
  for (const rel of files) {
    const content = readFileSync(join(rootDir, rel), 'utf8');
    violations.push(...evaluatePromptInjectionBoundary(rel, content, allowlist));
  }
  return { scannedFiles: files.length, violations };
}

export function runPromptInjectionBoundaryGate({
  rootDir = DEFAULT_ROOT,
  allowlist = RULE_B_ALLOWLIST,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const { scannedFiles, violations } = scanPromptInjectionBoundary(rootDir, allowlist);
  if (violations.length === 0) {
    log(`[prompt-injection-boundary-gate] PASS (scanned=${scannedFiles}, violations=0)`);
    return { code: 0, ok: true, scannedFiles, violations };
  }
  for (const v of violations) {
    error(
      `[prompt-injection-boundary-gate] FAIL [Rule ${v.rule}] ${v.file}:${v.line}: ${v.message}`,
    );
  }
  error(
    `[prompt-injection-boundary-gate] FAIL (${violations.length} violation(s) across ${scannedFiles} files; see docs/ops/prompts.md; re-run \`node scripts/gates/prompt-injection-boundary-gate.mjs\`)`,
  );
  return { code: 1, ok: false, scannedFiles, violations };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const outcome = runPromptInjectionBoundaryGate();
  process.exit(outcome.code);
}
