#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseSync } from 'oxc-parser';
import { GATE_JS_TS_EXT_RE, isGateExcludedPath } from '../lib/gate-scope.mjs';

const NAME = 'test-habits-ratchet';
const BASELINE = 'scripts/gates/test-habits-baseline.json';
const REPO_MIN_FILES = 800;
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)(?:test|e2e)\/.*\.[cm]?[jt]sx?$/;
const PRODUCT_SOURCE = /(?:^|\/)src\/.*\.(?:[cm]?[jt]sx?|css)$|(?:^|\/)src$/;

const HABITS = {
  fixedWait: 'waits a fixed time; wait for the condition, or use a fake clock',
  styleValue: 'asserts a class name or a CSS value; assert what the user can see or do',
  sourceText:
    'reads product source as text; run the behaviour, or move a repository rule to scripts/gates',
};

const isNumber = (node) =>
  (node?.type === 'Literal' && typeof node.value === 'number' && node.value > 0) ||
  (node?.type === 'BinaryExpression' && isNumber(node.left) && isNumber(node.right));

const nameOf = (callee) =>
  callee?.type === 'Identifier'
    ? callee.name
    : callee?.type === 'MemberExpression'
      ? callee.property?.name
      : undefined;

function strings(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.type === 'Literal' && typeof node.value === 'string') found.push(node.value);
  if (node.type === 'TemplateElement') found.push(node.value.cooked ?? '');
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') strings(value, found);
  }
  return found;
}

function habitOf(call) {
  const name = nameOf(call.callee);
  const [first, second] = call.arguments;
  if (name === 'setTimeout') {
    const resolvesOnly = first?.type === 'Identifier' && isNumber(second);
    return resolvesOnly || isNumber(first) ? 'fixedWait' : null;
  }
  if (['waitForTimeout', 'sleep', 'delay'].includes(name) && isNumber(first)) return 'fixedWait';
  if (['toHaveClass', 'toHaveCSS', 'getComputedStyle'].includes(name)) return 'styleValue';
  if (['readFileSync', 'readFile'].includes(name)) {
    return PRODUCT_SOURCE.test(strings(first).join('/')) ? 'sourceText' : null;
  }
  return null;
}

export function findTestHabits(text, filename) {
  const { program, errors } = parseSync(filename, text, { sourceType: 'unambiguous' });
  if (errors.length > 0) throw new Error(`could not parse ${filename}: ${errors[0].message}`);
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const habit = node.type === 'CallExpression' ? habitOf(node) : null;
    if (habit) found.push({ habit, line: text.slice(0, node.start).split('\n').length });
    for (const value of Object.values(node)) visit(value);
  };
  visit(program);
  return found.sort((a, b) => a.line - b.line);
}

export function isTestFile(path) {
  return (
    TEST_FILE.test(path) &&
    GATE_JS_TS_EXT_RE.test(path) &&
    !path.startsWith('scripts/gates/') &&
    !isGateExcludedPath(path)
  );
}

export function newHabits(found, baseline) {
  return Object.entries(found).flatMap(([file, habits]) =>
    Object.keys(HABITS).flatMap((habit) => {
      const here = habits.filter((one) => one.habit === habit);
      const allowed = baseline[file]?.[habit] ?? 0;
      return here.length > allowed
        ? [{ file, habit, allowed, lines: here.map((h) => h.line) }]
        : [];
    }),
  );
}

function countsOf(found) {
  const counts = {};
  for (const [file, habits] of Object.entries(found)) {
    counts[file] = {};
    for (const { habit } of habits) counts[file][habit] = (counts[file][habit] ?? 0) + 1;
  }
  return counts;
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: resolve(import.meta.dirname, '../..') },
      'min-files': { type: 'string', default: String(REPO_MIN_FILES) },
      'update-baseline': { type: 'boolean', default: false },
    },
  });
  const baselinePath = resolve(values.root, BASELINE);
  const files = execFileSync('git', ['ls-files', '-z'], {
    cwd: values.root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((path) => isTestFile(path) && existsSync(resolve(values.root, path)))
    .sort();
  const found = {};
  for (const file of files) {
    const habits = findTestHabits(readFileSync(resolve(values.root, file), 'utf8'), file);
    if (habits.length > 0) found[file] = habits;
  }
  const totals = Object.keys(HABITS)
    .map(
      (habit) =>
        `${habit}=${
          Object.values(found)
            .flat()
            .filter((h) => h.habit === habit).length
        }`,
    )
    .join(', ');
  console.log(`[${NAME}] scanned ${files.length} test files: ${totals}`);
  if (files.length < Number(values['min-files'])) {
    console.error(`[${NAME}] FAIL: expected at least ${values['min-files']} test files`);
    return 2;
  }
  if (values['update-baseline']) {
    writeFileSync(baselinePath, `${JSON.stringify(countsOf(found), null, 2)}\n`);
    return 0;
  }
  const added = newHabits(found, JSON.parse(readFileSync(baselinePath, 'utf8')));
  for (const { file, habit, allowed, lines } of added) {
    console.error(
      `[${NAME}] ${file}: ${lines.length} ${habit} (allowed ${allowed}), lines ${lines.join(', ')}: ${HABITS[habit]}`,
    );
  }
  return added.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
