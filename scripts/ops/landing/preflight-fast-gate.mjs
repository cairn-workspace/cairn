#!/usr/bin/env node
// Exact-tree local gate used before pushing a preflight ref. It deliberately
// runs only the same real engineering checks as prepush; CI remains the full
// verification layer.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mergeBase } from '../../lib/diff-base.mjs';
import { prepushPlan } from '../../release/prepush.mjs';

export const HOST_UNREACHABLE = 255;

function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function listPaths(cwd = process.cwd()) {
  const base = mergeBase(cwd, 'origin/main');
  if (!base) return git(['diff', '--name-only', 'HEAD^...HEAD'], cwd).split('\n').filter(Boolean);
  process.env.PREPUSH_BASE_SHA = base;
  // Deleted paths are in the diff but cannot be linted, formatted or added;
  // dropping them here keeps removal-heavy branches landable.
  return git(['diff', '--name-only', `${base}...HEAD`], cwd)
    .split('\n')
    .filter(Boolean)
    .filter((path) => existsSync(join(cwd, path)));
}

export function fastGatePlan(paths, _lastFailedTests = [], _options = {}) {
  return [['node', 'scripts/ops/landing/revert-guard.mjs'], ...prepushPlan(paths, 'local')];
}

function run(step, cwd) {
  console.log(`[preflight-fast-gate] ${step.join(' ')}`);
  const result = spawnSync(step[0], step.slice(1), { cwd, stdio: 'inherit', env: process.env });
  return result.status ?? 1;
}

export function refreshMain({ cwd, attempts = 3 }) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = spawnSync('git', ['fetch', 'origin', 'main'], { cwd, stdio: 'inherit' });
    if (result.status === 0) return true;
  }
  console.error('[preflight-fast-gate] could not fetch origin/main');
  return false;
}

export function applyMechanicalFixes({ cwd }) {
  if (git(['status', '--porcelain'], cwd) !== '') return false;
  const paths = listPaths(cwd).filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  if (paths.length === 0) return false;
  const check = spawnSync('pnpm', ['exec', 'biome', 'check', '--write', ...paths], {
    cwd,
    stdio: 'inherit',
  });
  if (check.status !== 0 || git(['status', '--porcelain'], cwd) === '') return false;
  execFileSync('git', ['add', '--', ...paths], { cwd });
  execFileSync('git', ['commit', '--amend', '--no-edit', '-q'], { cwd });
  console.log('[preflight-fast-gate] formatted changed source files and folded them into HEAD');
  return true;
}

export function main({ cwd = process.cwd() } = {}) {
  // --cheap-checks and --last-failed are accepted for call-site compatibility;
  // retry minimization was intentionally removed, so both run the same real gate.
  const paths = listPaths(cwd);
  const failures = [];
  for (const step of fastGatePlan(paths)) {
    const code = run(step, cwd);
    if (code !== 0) failures.push({ step, code });
  }
  if (failures.length > 0) {
    console.error(`[preflight-fast-gate] ${failures.length} stage(s) failed; nothing is pushed.`);
    for (const failure of failures)
      console.error(`  ${failure.step.join(' ')} (exit ${failure.code})`);
    return failures[0].code || 1;
  }
  console.log('[preflight-fast-gate] PASS');
  return 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main());
}
