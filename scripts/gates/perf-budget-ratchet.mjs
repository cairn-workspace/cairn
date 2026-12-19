#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const BUDGETS_REL = 'apps/web/perf/budgets.json';

const RENAMED_KEYS = {
  'idleCpu.waiting.treePercent': 'idleCpu.waiting.drawnQuadsPerFrame',
};

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseArgs(argv) {
  const result = { base: '', root: resolve(import.meta.dirname, '../..') };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== '--base' && arg !== '--root') continue;
    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${arg}`);
    if (arg === '--base') result.base = value;
    else result.root = resolve(value);
    index += 1;
  }
  return result;
}

function defaultBase(root) {
  const configured = process.env.PERF_BUDGET_BASE_SHA || process.env.PREPUSH_BASE_SHA || '';
  if (configured) return configured;
  return git(root, ['merge-base', 'origin/main', 'HEAD']).trim();
}

export function findLoosenedCeilings(root, base) {
  const before = JSON.parse(git(root, ['show', `${base}:${BUDGETS_REL}`])).ceilings;
  const after = JSON.parse(readFileSync(resolve(root, BUDGETS_REL), 'utf8')).ceilings;
  const loosened = [];
  for (const [key, was] of Object.entries(before)) {
    const now = after[key];
    const renamedTo = RENAMED_KEYS[key];
    if (now === undefined && renamedTo !== undefined && after[renamedTo] !== undefined) continue;
    if (now === undefined) loosened.push({ key, was, now: 'removed' });
    else if (now > was) loosened.push({ key, was, now });
  }
  return loosened;
}

export function runPerfBudgetRatchet({
  root = resolve(import.meta.dirname, '../..'),
  base = '',
  log = (message) => console.log(message),
  error = (message) => console.error(message),
} = {}) {
  const effectiveBase = base || defaultBase(root);
  if (!effectiveBase) throw new Error('perf-budget-ratchet requires a base SHA');
  const loosened = findLoosenedCeilings(root, effectiveBase);
  for (const { key, was, now } of loosened) {
    error(
      `${BUDGETS_REL}: ${key} ceiling ${was} -> ${now}; a smoothness ceiling never goes up. Fix the regression instead; raising or removing a ceiling needs the owner's approval.`,
    );
  }
  log(
    `perf-budget-ratchet: ${loosened.length} loosened ceiling(s) against ${effectiveBase.slice(0, 9)}`,
  );
  return loosened.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = runPerfBudgetRatchet(parseArgs(process.argv.slice(2)));
  } catch (cause) {
    console.error(`perf-budget-ratchet: ${cause.message}`);
    process.exitCode = 2;
  }
}
