#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SCRATCH_ROOT = join(homedir(), '.cairn-scratch');
export const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const PROTECTED_ENTRIES = new Set(['mt']);

export function scratchRoot() {
  return resolve(DEFAULT_SCRATCH_ROOT);
}

export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep));
}

export function inUseEntries(root, cwds) {
  const used = new Set();
  for (const entry of scratchEntries(root)) {
    if (cwds.some((cwd) => isInside(entry.path, cwd))) used.add(entry.path);
  }
  return used;
}

export function scratchEntries(root) {
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names.map((name) => {
    const path = join(root, name);
    const stat = lstatSync(path);
    return { name, path, mtimeMs: stat.mtimeMs };
  });
}

function processCwds() {
  try {
    const out = execFileSync('lsof', ['-n', '-Fpn', '-d', 'cwd'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .filter((line) => line.startsWith('n'))
      .map((line) => line.slice(1));
  } catch {
    return [];
  }
}

function registeredWorktreeRepo(dir) {
  const dotGit = join(dir, '.git');
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return null;
  const match = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'));
  if (match === null) return null;
  const gitDir = resolve(dir, match[1].trim());
  const repo = dirname(dirname(dirname(gitDir)));
  if (!gitDir.startsWith(join(repo, '.git', 'worktrees') + sep)) return null;
  try {
    const listed = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
    });
    return listed.split('\n').includes(`worktree ${dir}`) ? repo : null;
  } catch {
    return null;
  }
}

export function removeScratchEntry(entry) {
  const repo = registeredWorktreeRepo(entry.path);
  if (repo !== null) {
    execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', entry.path], {
      stdio: 'ignore',
    });
    execFileSync('git', ['-C', repo, 'worktree', 'prune'], { stdio: 'ignore' });
    return;
  }
  rmSync(entry.path, { recursive: true, force: true });
}

export function reapScratch({
  root = scratchRoot(),
  now = Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  cwds = processCwds(),
  dryRun = false,
  log = () => {},
} = {}) {
  const used = inUseEntries(root, cwds);
  const removed = [];
  for (const entry of scratchEntries(root)) {
    if (PROTECTED_ENTRIES.has(entry.name)) continue;
    if (used.has(entry.path)) {
      log(`keep ${entry.name}: a process is using it`);
      continue;
    }
    if (now - entry.mtimeMs < maxAgeMs) {
      log(`keep ${entry.name}: touched recently`);
      continue;
    }
    if (!dryRun) {
      try {
        removeScratchEntry(entry);
      } catch (error) {
        log(`keep ${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
    }
    removed.push(entry.path);
  }
  return removed;
}

function slugOf(name) {
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug === '') throw new Error('scratch name must contain a letter or digit');
  return slug.slice(0, 60);
}

function main(argv) {
  const [command, ...rest] = argv;
  const root = scratchRoot();
  if (command === 'new') {
    const name = rest[0];
    if (name === undefined) throw new Error('usage: scratch-root.mjs new <name>');
    const dir = join(
      root,
      `${slugOf(name)}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`,
    );
    mkdirSync(dir, { recursive: true });
    process.stdout.write(`${dir}\n`);
    return;
  }
  if (command === 'reap') {
    const dryRun = rest.includes('--dry-run');
    const at = rest.indexOf('--older-than-hours');
    const hours = at === -1 ? null : Number(rest[at + 1]);
    const maxAgeMs = hours === null ? DEFAULT_MAX_AGE_MS : hours * 60 * 60 * 1000;
    mkdirSync(root, { recursive: true });
    const removed = reapScratch({
      root,
      maxAgeMs,
      dryRun,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(
      `${dryRun ? 'would remove' : 'removed'} ${removed.length} scratch entr${
        removed.length === 1 ? 'y' : 'ies'
      } under ${root}\n`,
    );
    return;
  }
  process.stderr.write(
    'usage: scratch-root.mjs <new <name> | reap [--dry-run] [--older-than-hours N]>\n',
  );
  process.exitCode = 2;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
