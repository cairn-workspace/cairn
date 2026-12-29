#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const NEGATED_CLI_IF_RE = /^\s*if\s+!\s*(?:command\s+-v|which)\s+([A-Za-z0-9_.-]+)/;
const POSITIVE_CLI_IF_RE = /^\s*if\s+(?:command\s+-v|which)\s+([A-Za-z0-9_.-]+)/;
const FI_RE = /^\s*fi\b/;
const ELSE_RE = /^\s*(?:else|elif)\b/;
const EXIT_ZERO_RE = /\bexit\s+0\b/;
const REQUIRED_ACTION_RE =
  /\b(?:nsh\s+(?:package|test|check)|vitest|cargo\s+test|playwright\s+test|pytest)\b/;

export function scanWorkflowForSilentSkips(filePath, content) {
  const violations = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const negMatch = NEGATED_CLI_IF_RE.exec(line);
    if (negMatch) {
      const cli = negMatch[1];
      let end = i;
      let hasExitZero = false;
      for (let j = i + 1; j < Math.min(lines.length, i + 15); j += 1) {
        if (EXIT_ZERO_RE.test(lines[j])) hasExitZero = true;
        if (FI_RE.test(lines[j])) {
          end = j;
          break;
        }
      }
      if (hasExitZero) {
        violations.push({
          file: filePath,
          line: i + 1,
          endLine: end + 1,
          rule: 'silent-cli-exit-zero',
          cli,
          message: `silently exits 0 when required CLI "${cli}" is missing`,
        });
      }
      continue;
    }

    const posMatch = POSITIVE_CLI_IF_RE.exec(line);
    if (posMatch) {
      const cli = posMatch[1];
      let hasElse = false;
      let guardsRequiredAction = false;
      let end = i;
      let depth = 1;
      for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
        const inner = lines[j];
        if (/^\s*if\b/.test(inner)) depth += 1;
        if (depth === 1 && ELSE_RE.test(inner)) hasElse = true;
        if (REQUIRED_ACTION_RE.test(inner)) guardsRequiredAction = true;
        if (FI_RE.test(inner)) {
          depth -= 1;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
      if (guardsRequiredAction && !hasElse) {
        violations.push({
          file: filePath,
          line: i + 1,
          endLine: end + 1,
          rule: 'silent-cli-guard-no-else',
          cli,
          message: `silently skips required build/test step when CLI "${cli}" is missing`,
        });
      }
    }
  }

  return violations;
}

export function runWorkflowSilentSkipGate(rootDir = DEFAULT_ROOT) {
  const workflowsDir = resolve(rootDir, '.github/workflows');
  if (!existsSync(workflowsDir)) {
    return { ok: true, checkedFiles: 0, violations: [] };
  }
  const files = readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  const violations = [];
  for (const name of files) {
    const abs = join(workflowsDir, name);
    const rel = relative(rootDir, abs).replaceAll('\\', '/');
    const content = readFileSync(abs, 'utf8');
    violations.push(...scanWorkflowForSilentSkips(rel, content));
  }
  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    violations,
  };
}

function main() {
  const result = runWorkflowSilentSkipGate(DEFAULT_ROOT);
  if (result.ok) {
    console.log(
      `[workflow-silent-skip-gate] PASS (${result.checkedFiles} workflows checked, 0 violations)`,
    );
    return;
  }
  console.error(
    `[workflow-silent-skip-gate] FAIL (${result.violations.length} violations across ${result.checkedFiles} workflows):`,
  );
  for (const v of result.violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
  }
  console.error(
    `[workflow-silent-skip-gate] See docs/ops/ci-playbook.md; re-run \`node scripts/gates/workflow-silent-skip-gate.mjs\``,
  );
  process.exit(1);
}

const isEntrypoint =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isEntrypoint) {
  main();
}
