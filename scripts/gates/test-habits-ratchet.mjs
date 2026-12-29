#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseSync } from 'oxc-parser';
import { GATE_JS_TS_EXT_RE, isGateExcludedPath } from '../lib/gate-scope.mjs';

const NAME = 'test-habits-ratchet';
const REPO_MIN_FILES = 800;
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)(?:test|e2e)\/.*\.[cm]?[jt]sx?$/;

const FIXED_WAIT_MESSAGE = 'waits a fixed time; wait for the condition, or use a fake clock';

const isNumber = (node) =>
  (node?.type === 'Literal' && typeof node.value === 'number' && node.value > 0) ||
  (node?.type === 'BinaryExpression' && isNumber(node.left) && isNumber(node.right));

const nameOf = (callee) =>
  callee?.type === 'Identifier'
    ? callee.name
    : callee?.type === 'MemberExpression'
      ? callee.property?.name
      : undefined;

function habitOf(call) {
  const name = nameOf(call.callee);
  const [first, second] = call.arguments;
  if (name === 'setTimeout') {
    const resolvesOnly = first?.type === 'Identifier' && isNumber(second);
    return resolvesOnly || isNumber(first) ? 'fixedWait' : null;
  }
  if (['waitForTimeout', 'sleep', 'delay'].includes(name) && isNumber(first)) return 'fixedWait';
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

function addedLineNumbers(diffText) {
  const added = new Map();
  let currentFile = null;
  let nextLine = 0;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length);
      if (!added.has(currentFile)) added.set(currentFile, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      nextLine = Number(hunk[1]);
      continue;
    }
    if (currentFile === null) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      added.get(currentFile).add(nextLine);
      nextLine += 1;
    } else if (!line.startsWith('-')) {
      nextLine += 1;
    }
  }
  return added;
}

export function findAddedFixedWaits(root, base) {
  const diff = execFileSync('git', ['diff', '-U0', base, '--'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const addedByFile = addedLineNumbers(diff);
  const violations = [];
  for (const [file, lines] of addedByFile) {
    if (!isTestFile(file) || lines.size === 0) continue;
    const abs = resolve(root, file);
    if (!existsSync(abs)) continue;
    const hits = findTestHabits(readFileSync(abs, 'utf8'), file).filter((h) => lines.has(h.line));
    if (hits.length > 0) violations.push({ file, lines: hits.map((h) => h.line) });
  }
  return violations;
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: resolve(import.meta.dirname, '../..') },
      'min-files': { type: 'string', default: String(REPO_MIN_FILES) },
      strict: { type: 'boolean', default: false },
      diff: { type: 'string' },
    },
  });

  if (values.diff) {
    const violations = findAddedFixedWaits(values.root, values.diff);
    for (const { file, lines } of violations) {
      console.error(
        `[${NAME}] ${file}: added fixedWait on line(s) ${lines.join(', ')}: ${FIXED_WAIT_MESSAGE}`,
      );
    }
    console.log(`[${NAME}] diff vs ${values.diff}: addedFixedWait=${violations.length}`);
    return violations.length > 0 ? 1 : 0;
  }

  const files = execFileSync('git', ['ls-files', '-z'], {
    cwd: values.root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((path) => isTestFile(path) && existsSync(resolve(values.root, path)))
    .sort();
  const found = [];
  let totalFixedWaits = 0;
  for (const file of files) {
    const habits = findTestHabits(readFileSync(resolve(values.root, file), 'utf8'), file);
    if (habits.length > 0) {
      totalFixedWaits += habits.length;
      found.push({ file, lines: habits.map((h) => h.line) });
    }
  }
  const modeLabel = values.strict ? 'strict' : 'advisory';
  console.log(
    `[${NAME}] scanned ${files.length} test files: fixedWait=${totalFixedWaits} (${modeLabel})`,
  );
  if (files.length < Number(values['min-files'])) {
    console.error(`[${NAME}] FAIL: expected at least ${values['min-files']} test files`);
    return 2;
  }
  if (values.strict && found.length > 0) {
    for (const { file, lines } of found) {
      console.error(
        `[${NAME}] ${file}: fixedWait on line(s) ${lines.join(', ')}: ${FIXED_WAIT_MESSAGE}`,
      );
    }
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  const code = main();
  if (code !== 0)
    console.error(
      `[${NAME}] See docs/ops/verification-3-layer.md; re-run \`node scripts/gates/test-habits-ratchet.mjs\``,
    );
  process.exitCode = code;
}
