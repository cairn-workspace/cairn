#!/usr/bin/env node
// Minimal pre-push verification: real build, typecheck, lint, security,
// migration validation, and affected unit tests. No documentation rituals,
// retry state, or self-test inventory.

import { execFileSync, spawnSync } from 'node:child_process';

const DOC_ONLY = /^(docs\/|[^/]+\.md$|\.claude\/skills\/[^/]+\/[^/]+\.md$)/;

export function changedPaths(base = process.env.PREPUSH_BASE_SHA || '') {
  const range = base ? `${base}...HEAD` : 'HEAD';
  try {
    return execFileSync('git', ['diff', '--name-only', range], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
  } catch {
    return execFileSync('git', ['diff', '--name-only', 'HEAD^...HEAD'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
  }
}

export function hasCode(paths) {
  return paths.length === 0 || paths.some((path) => !DOC_ONLY.test(path));
}

const NATIVE_GATE_PATHS = /^(apps\/native\/|apps\/web\/perf\/(fixtures\/|budgets\.json))/;

export function needsNativeGate(paths) {
  return paths.some((path) => NATIVE_GATE_PATHS.test(path));
}

export function prepushPlan(paths, mode = 'local') {
  const steps = [
    ['node', 'scripts/ops/secret-scan.mjs'],
    ['node', 'scripts/public-content-gate.mjs'],
    ['node', 'scripts/allowlist-commit-gate.mjs'],
    ['node', 'scripts/lessons-freeze-gate.mjs'],
    ['pnpm', 'lint'],
  ];
  if (!hasCode(paths) && mode !== 'ci') return steps;
  steps.push(
    ['pnpm', 'typecheck'],
    ['pnpm', 'build'],
    ['node', 'scripts/import-cycle-gate.mjs'],
    ['node', 'scripts/type-escape-ratchet.mjs'],
    ['node', 'scripts/comment-source-gate.mjs'],
    ['node', 'scripts/file-lines-ratchet.mjs'],
    ['node', 'scripts/unicode-text-matching-gate.mjs'],
    ['pnpm', 'test:changed'],
    ['pnpm', '--filter', '@xiechimon/cairn', 'db:check'],
    [
      'sh',
      '-c',
      'pnpm --filter @xiechimon/cairn db:generate && { [ ! -d apps/server/drizzle ] || { git add -N apps/server/drizzle && git diff --exit-code apps/server/drizzle; }; }',
    ],
  );
  if (mode === 'local' && needsNativeGate(paths)) {
    steps.push(['scripts/ops/mini-run.sh', '--', 'bash', 'apps/native/gate/run.sh']);
  }
  return steps;
}

function printUsage() {
  console.error('Usage: pnpm prepush [--ci|--advisory|--has-code]');
}

function run(step) {
  console.log(`[prepush] ${step.join(' ')}`);
  const result = spawnSync(step[0], step.slice(1), { stdio: 'inherit', env: process.env });
  return result.status ?? 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = process.argv[2] ?? '';
  if (!['', '--ci', '--advisory', '--has-code'].includes(arg)) {
    printUsage();
    process.exit(2);
  }
  const paths = changedPaths();
  if (arg === '--has-code') {
    console.log(String(hasCode(paths)));
    process.exit(0);
  }
  const mode = arg === '--ci' ? 'ci' : arg === '--advisory' ? 'advisory' : 'local';
  const failures = [];
  for (const step of prepushPlan(paths, mode)) {
    const code = run(step);
    if (code !== 0) failures.push({ step, code });
  }
  if (failures.length > 0) {
    console.error(`[prepush] ${failures.length} check(s) failed`);
    for (const failure of failures)
      console.error(`  ${failure.step.join(' ')} (exit ${failure.code})`);
    process.exit(1);
  }
  console.log('[prepush] PASS');
}
