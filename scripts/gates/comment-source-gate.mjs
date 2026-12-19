#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { parseSync } from 'oxc-parser';

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.css',
]);
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'build', '.claude']);
const EXCEPTION_PREFIX = 'Comment-Exception:';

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
    if (arg === '--base') {
      if (!argv[index + 1]) throw new Error('Missing value for --base');
      result.base = argv[index + 1];
      index += 1;
    } else if (arg === '--root') {
      if (!argv[index + 1]) throw new Error('Missing value for --root');
      result.root = resolve(argv[index + 1]);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

function defaultBase(root) {
  const configured = process.env.COMMENT_SOURCE_BASE_SHA || process.env.PREPUSH_BASE_SHA || '';
  if (configured) return configured;
  return git(root, ['merge-base', 'origin/main', 'HEAD']).trim();
}

function lineStarts(text) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1);
  }
  return starts;
}

function lineForPosition(starts, position) {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= position) {
      if (middle === starts.length - 1 || starts[middle + 1] > position) return middle + 1;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return 1;
}

function scanCssComments(text) {
  const ranges = [];
  let state = 'normal';
  let quote = '';
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (state === 'string') {
      if (char === '\\') index += 1;
      else if (char === quote) state = 'normal';
      continue;
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        ranges.push({ start, end: index + 2 });
        state = 'normal';
        index += 1;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      state = 'string';
      quote = char;
    } else if (char === '/' && next === '*') {
      state = 'block';
      start = index;
      index += 1;
    }
  }
  if (state === 'block') ranges.push({ start, end: text.length });
  return ranges;
}

function scanJsComments(text, extension) {
  const result = parseSync(`source${extension}`, text, { sourceType: 'unambiguous' });
  if (result.errors.length > 0) {
    const details = result.errors
      .slice(0, 3)
      .map((parseError) => parseError.message ?? String(parseError))
      .join('; ');
    throw new Error(`could not parse source comments: ${details}`);
  }
  return result.comments
    .filter((comment) => !(comment.start === 0 && text.startsWith('#!')))
    .map((comment) => ({ start: comment.start, end: comment.end }));
}

export function commentRanges(text, extension) {
  return extension === '.css' ? scanCssComments(text) : scanJsComments(text, extension);
}

export function addedLinesFromDiff(diff) {
  const lines = new Set();
  let newLine = 0;
  for (const patchLine of diff.split('\n')) {
    const hunk = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)/.exec(patchLine);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (patchLine.startsWith('+') && !patchLine.startsWith('+++')) {
      lines.add(newLine);
      newLine += 1;
    } else if (patchLine.startsWith(' ')) {
      newLine += 1;
    }
  }
  return lines;
}

function sourceExtension(path) {
  const lower = path.toLowerCase();
  for (const suffix of ['.d.ts', '.d.mts', '.d.cts']) {
    if (lower.endsWith(suffix)) return suffix;
  }
  return extname(path);
}

function changedSourceFiles(root, base) {
  const output = git(root, ['diff', '-M', '--name-status', '-z', '--diff-filter=ACMR', base]);
  const parts = output.split('\0').filter(Boolean);
  const files = [];
  for (let index = 0; index < parts.length; ) {
    const status = parts[index];
    index += 1;
    let oldPath = null;
    if (status.startsWith('R') || status.startsWith('C')) {
      oldPath = parts[index] ?? null;
      index += 1;
    }
    const path = parts[index];
    index += 1;
    if (!path) continue;
    if (!SOURCE_EXTENSIONS.has(extname(path))) continue;
    if (path.split('/').some((segment) => EXCLUDED_DIRS.has(segment))) continue;
    if (!existsSync(resolve(root, path))) continue;
    files.push({ oldPath, path });
  }
  return files;
}

function exceptionPaths(root, base) {
  let output = '';
  try {
    output = git(root, ['log', '--format=%B%x00', `${base}..HEAD`]);
  } catch {
    return new Map();
  }
  const exceptions = new Map();
  for (const line of output.split('\n')) {
    if (!line.startsWith(EXCEPTION_PREFIX)) continue;
    const rest = line.slice(EXCEPTION_PREFIX.length).trim();
    const match = /^(\S+)\s+(.{8,})$/.exec(rest);
    if (match) exceptions.set(match[1], match[2].trim());
  }
  return exceptions;
}

export function findCommentViolations(root, base, readFile = readFileSync) {
  const violations = [];
  let scannedFiles = 0;
  for (const { oldPath, path } of changedSourceFiles(root, base)) {
    scannedFiles += 1;
    const fullPath = resolve(root, path);
    const diffArgs = ['diff', '-M', '--no-ext-diff', '--no-textconv', '--unified=0', base, '--'];
    if (oldPath) diffArgs.push(oldPath);
    diffArgs.push(path);
    const diff = git(root, diffArgs);
    const added = addedLinesFromDiff(diff);
    if (added.size === 0) continue;
    const text = readFile(fullPath, 'utf8');
    const starts = lineStarts(text);
    const lines = new Set();
    for (const range of commentRanges(text, sourceExtension(path))) {
      const first = lineForPosition(starts, range.start);
      const last = lineForPosition(starts, Math.max(range.start, range.end - 1));
      for (let line = first; line <= last; line += 1) {
        if (added.has(line)) lines.add(line);
      }
    }
    for (const line of [...lines].sort((a, b) => a - b)) {
      violations.push({ path, line });
    }
  }
  return { scannedFiles, violations };
}

export function runCommentSourceGate({
  root = resolve(import.meta.dirname, '../..'),
  base = '',
  log = (message) => console.log(message),
  error = (message) => console.error(message),
} = {}) {
  const effectiveBase = base || defaultBase(root);
  if (!effectiveBase) throw new Error('comment-source-gate requires a base SHA');
  const { scannedFiles, violations } = findCommentViolations(root, effectiveBase);
  const exceptions = exceptionPaths(root, effectiveBase);
  const unexcused = violations.filter((violation) => !exceptions.has(violation.path));
  for (const violation of unexcused) {
    error(
      `${violation.path}:${violation.line}: new source comment; make the code carry the meaning or add "Comment-Exception: ${violation.path} <why the code cannot>" to the commit`,
    );
  }
  const excused = violations.length - unexcused.length;
  log(
    `comment-source-gate: scanned ${scannedFiles} changed source file(s), ${unexcused.length} unexcused new comment line(s), ${excused} exception-covered`,
  );
  return unexcused.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const args = parseArgs(process.argv.slice(2));
    process.exitCode = runCommentSourceGate(args);
  } catch (cause) {
    console.error(`comment-source-gate: ${cause.message}`);
    process.exitCode = 2;
  }
}
