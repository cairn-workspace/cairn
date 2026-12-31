#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGateScope, resolveRepoGateMin } from '../lib/gate-scope.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..');

const SCAN_ROOTS = [
  'apps/nsh/src',
  'apps/server/src/runtime/tasks',
  'apps/server/src/system',
  'apps/server/src/state/schedules',
];

const CANONICAL_WIRING = [
  {
    file: 'apps/server/src/runtime/tasks/todos.ts',
    helpers: ['sortArchivedTodosDesc', 'sortTodosByRecencyDesc', 'sortTodosForQueue'],
    importRe: /from\s+['"]@cairn\/shared\/recency-order['"]/,
  },
  {
    file: 'apps/server/src/system/bootstrap.ts',
    helpers: ['sortArchivedTodosDesc', 'sortByTimestampDesc'],
    importRe: /from\s+['"]@cairn\/shared\/recency-order['"]/,
  },
  {
    file: 'apps/server/src/runtime/tasks/tasks.ts',
    helpers: ['sortTodosByRecencyDesc', 'sortTodosForQueue'],
    importRe: /from\s+['"]@cairn\/shared\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/store/app-store/projects.ts',
    helpers: ['sortArchivedTodosDesc', 'sortTodosByRecencyDesc', 'sortTodosForQueue'],
    importRe: /from\s+['"]\.\.\/\.\.\/lib\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/features/shell/PhoneSessionsSheet.mobile.tsx',
    helpers: ['sortTodosByRecencyDesc'],
    importRe: /from\s+['"]\.\.\/\.\.\/lib\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/features/settings/Memories.tsx',
    helpers: ['sortByTimestampDesc'],
    importRe: /from\s+['"](?:\.\.\/)+lib\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/features/settings/AutomationsSection.tsx',
    helpers: ['sortByTimestampDesc'],
    importRe: /from\s+['"](?:\.\.\/)+lib\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/features/conversation/ComposerSuggestions.tsx',
    helpers: ['sortTodosByRecencyDesc'],
    importRe: /from\s+['"](?:\.\.\/)+lib\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/lib/search-items.ts',
    helpers: ['sortTodosByRecencyDesc'],
    importRe: /from\s+['"]\.\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/lib/start-suggestions.ts',
    helpers: ['sortTodosByRecencyDesc'],
    importRe: /from\s+['"]\.\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/store/project-settings.ts',
    helpers: ['sortByTimestampDesc'],
    importRe: /from\s+['"](?:\.\.\/)+lib\/recency-order['"]/,
  },
  {
    file: 'apps/nsh/src/lib/outputs.ts',
    helpers: ['sortTodosByRecencyDesc'],
    importRe: /from\s+['"]\.\/recency-order['"]/,
  },
];

const ASC_RECENCY_SORT_RE =
  /\.sort\s*\(\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*=>[^\n;]*?\b\1\.(?:lastRunAt|phaseAt|archivedAt|updatedAt)\b[^\n;]*?-[^\n;]*?\b\2\.(?:lastRunAt|phaseAt|archivedAt|updatedAt)\b/;
const CHRONOLOGICAL_ALLOW_RE = /\/\/\s*chronological-asc:\s*\S+/;
const SCHEDULE_FILE = 'apps/server/src/state/schedules/schedule-crud.ts';
const SCHEDULE_ASC_CREATED_RE = /\.orderBy\s*\(\s*asc\s*\(\s*schedule\.createdAt\s*\)/;
const SCHEDULE_DESC_LAST_RUN_RE = /desc\s*\(\s*schedule\.lastRunAt\s*\)/;

function walkFiles(dirPath, out) {
  if (!existsSync(dirPath)) return;
  for (const entry of readdirSync(dirPath).sort()) {
    const fullPath = join(dirPath, entry);
    if (statSync(fullPath).isDirectory()) {
      walkFiles(fullPath, out);
    } else if (
      (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
      !entry.endsWith('.test.ts') &&
      !entry.endsWith('.test.tsx') &&
      !entry.endsWith('.spec.ts') &&
      !entry.endsWith('.spec.tsx') &&
      !entry.endsWith('.d.ts')
    ) {
      out.push(fullPath);
    }
  }
}

export function scanRecencyOrder(repoRoot = DEFAULT_REPO_ROOT, { env = process.env } = {}) {
  const files = [];
  for (const relDir of SCAN_ROOTS) {
    walkFiles(join(repoRoot, relDir), files);
  }
  const minFiles = resolveRepoGateMin({
    targetDir: repoRoot,
    repoRoot: DEFAULT_REPO_ROOT,
    envVar: 'RECENCY_ORDER_MIN_FILES',
    repoMin: 40,
    fixtureMin: 1,
    env,
  });
  const scope = evaluateGateScope('recency-order-gate', files.length, minFiles, 'files');
  const violations = [];

  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/');
    const text = readFileSync(fullPath, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (ASC_RECENCY_SORT_RE.test(line)) {
        const prev = i > 0 ? lines[i - 1] : '';
        if (!CHRONOLOGICAL_ALLOW_RE.test(line) && !CHRONOLOGICAL_ALLOW_RE.test(prev)) {
          violations.push({
            kind: 'ascending-recency-sort',
            file: relPath,
            line: i + 1,
            snippet: line.trim(),
          });
        }
      }
    }
  }

  const schedulePath = join(repoRoot, SCHEDULE_FILE);
  if (existsSync(schedulePath)) {
    const text = readFileSync(schedulePath, 'utf8');
    if (SCHEDULE_ASC_CREATED_RE.test(text)) {
      violations.push({
        kind: 'schedule-ascending-createdAt',
        file: SCHEDULE_FILE,
        line: 1,
        snippet: 'schedule-crud.ts orders by asc(schedule.createdAt)',
      });
    }
    if (!SCHEDULE_DESC_LAST_RUN_RE.test(text)) {
      violations.push({
        kind: 'schedule-missing-desc-lastRunAt',
        file: SCHEDULE_FILE,
        line: 1,
        snippet: 'schedule-crud.ts must order by desc(schedule.lastRunAt)',
      });
    }
  }

  for (const spec of CANONICAL_WIRING) {
    const fullPath = join(repoRoot, spec.file);
    if (!existsSync(fullPath)) continue;
    const text = readFileSync(fullPath, 'utf8');
    if (!spec.importRe.test(text)) {
      violations.push({
        kind: 'missing-ssot-import',
        file: spec.file,
        line: 1,
        snippet: `must import from shared recency-order helper (${spec.importRe})`,
      });
      continue;
    }
    for (const helper of spec.helpers) {
      if (!new RegExp(`\\b${helper}\\b`).test(text)) {
        violations.push({
          kind: 'missing-ssot-helper',
          file: spec.file,
          line: 1,
          snippet: `must use ${helper} from shared recency-order helper`,
        });
      }
    }
  }

  return { scope, violations, scannedFiles: files.length };
}

export function checkRecencyOrder(repoRoot = DEFAULT_REPO_ROOT, opts = {}) {
  const { scope, violations, scannedFiles } = scanRecencyOrder(repoRoot, opts);
  if (!scope.ok) {
    return {
      ok: false,
      code: scope.code,
      scope,
      violations,
      scannedFiles,
      message: `${scope.line}\n${scope.error}`,
    };
  }
  if (violations.length === 0) {
    return {
      ok: true,
      code: 0,
      scope,
      violations,
      scannedFiles,
      message: `${scope.line}\n[recency-order-gate] PASS (0 recency-order violations across ${scannedFiles} files)`,
    };
  }
  const details = violations
    .map((v) => `  - [${v.kind}] ${v.file}:${v.line}: ${v.snippet}`)
    .join('\n');
  return {
    ok: false,
    code: 1,
    scope,
    violations,
    scannedFiles,
    message: `${scope.line}\n[recency-order-gate] FAIL (${violations.length} violation(s); use @cairn/shared/recency-order or apps/nsh/src/lib/recency-order.ts descending helpers):\n${details}`,
  };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const result = checkRecencyOrder();
  if (result.ok) {
    console.log(result.message);
  } else {
    console.error(result.message);
    console.error(
      `[recency-order-gate] Sort recent, resolved, and archived task/project/schedule lists newest-first via @cairn/shared/recency-order (up_next is the sole ascending exception; see AGENTS.md; re-run \`node scripts/gates/recency-order-gate.mjs\`).`,
    );
    process.exit(result.code);
  }
}
