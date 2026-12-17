import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeBase } from './diff-base.mjs';

const USAGE =
  'usage: node scripts/red-on-parent.mjs [--base <ref>] [--tests <glob>]... -- <test command...>';
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'e2e']);
const TEST_FILE = /\.(test|spec)\.[^/]+$/;
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

class Refusal extends Error {}

function parseArgs(argv) {
  const separator = argv.indexOf('--');
  if (separator === -1) throw new Refusal(USAGE);
  const command = argv.slice(separator + 1);
  if (command.length === 0) throw new Refusal(USAGE);
  const options = { base: undefined, tests: [], command };
  const flags = argv.slice(0, separator);
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    const value = flags[i + 1];
    if ((flag !== '--base' && flag !== '--tests') || value === undefined) {
      throw new Refusal(USAGE);
    }
    if (flag === '--base') options.base = value;
    else options.tests.push(value);
    i += 1;
  }
  return options;
}

function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      i += 1;
      if (glob[i + 1] === '/') {
        i += 1;
        source += '(?:.*/)?';
      } else source += '.*';
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function createTestMatcher(globs) {
  if (globs.length > 0) {
    const patterns = globs.map(globToRegExp);
    return (path) => patterns.some((pattern) => pattern.test(path));
  }
  return (path) => {
    const parts = path.split('/');
    return parts.slice(0, -1).some((part) => TEST_DIRS.has(part)) || TEST_FILE.test(parts.at(-1));
  };
}

function git(cwd, args, options = {}) {
  const run = spawnSync('git', args, {
    cwd,
    encoding: 'buffer',
    input: options.input,
    maxBuffer: 1 << 30,
  });
  if (run.error) throw run.error;
  return run;
}

function gitText(cwd, args) {
  const run = git(cwd, args);
  if (run.status !== 0) {
    throw new Refusal(`git ${args.join(' ')} failed: ${run.stderr.toString().trim()}`);
  }
  return run.stdout.toString();
}

function splitNul(text) {
  return text.split('\0').filter(Boolean);
}

function snapshot(root) {
  const paths = splitNul(
    gitText(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']),
  );
  const entries = new Map();
  for (const path of new Set(paths)) {
    const full = join(root, path);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      entries.set(path, 'missing');
      continue;
    }
    const hash = createHash('sha256');
    if (stat.isSymbolicLink()) hash.update(`link:${readlinkSync(full)}`);
    else if (stat.isFile()) hash.update(readFileSync(full));
    else hash.update(`other:${stat.mode}`);
    entries.set(path, `${(stat.mode & 0o777).toString(8)}:${hash.digest('hex')}`);
  }
  return entries;
}

function diffSnapshots(before, after) {
  const changed = [];
  for (const [path, value] of before) {
    if (after.get(path) !== value) changed.push(path);
  }
  const added = [...after.keys()].filter((path) => !before.has(path));
  return { changed, added };
}

function resolveBase(root, requested) {
  if (requested === undefined) {
    const base = mergeBase(root, 'origin/main');
    if (!base) throw new Refusal('no merge-base with origin/main; pass --base <ref>');
    return base;
  }
  const run = git(root, ['rev-parse', '--verify', '--quiet', `${requested}^{commit}`]);
  if (run.status !== 0) throw new Refusal(`unknown base ref: ${requested}`);
  return run.stdout.toString().trim();
}

function assertNoUnmerged(root) {
  const unmerged = splitNul(gitText(root, ['diff', '--name-only', '-z', '--diff-filter=U']));
  if (unmerged.length > 0) {
    throw new Refusal(`unresolved merge conflicts, cannot reverse-apply: ${unmerged.join(', ')}`);
  }
}

function buildPatch(root, base, isTest) {
  const tracked = splitNul(
    gitText(root, ['diff', '--no-renames', '--name-only', '-z', base, '--']),
  ).filter((path) => !isTest(path));
  const untracked = splitNul(
    gitText(root, ['ls-files', '-z', '--others', '--exclude-standard']),
  ).filter((path) => !isTest(path));
  const chunks = [];
  if (tracked.length > 0) {
    chunks.push(gitText(root, ['diff', '--no-renames', '--binary', base, '--', ...tracked]));
  }
  for (const path of untracked) {
    const run = git(root, ['diff', '--no-index', '--binary', '--', '/dev/null', path]);
    if (run.status !== 0 && run.status !== 1) {
      throw new Refusal(`cannot diff untracked ${path}: ${run.stderr.toString().trim()}`);
    }
    chunks.push(run.stdout.toString());
  }
  return { patch: chunks.join(''), files: [...tracked, ...untracked] };
}

function applyPatch(root, patchPath, reverse, checkOnly) {
  const args = ['apply', '--binary', '--whitespace=nowarn'];
  if (reverse) args.push('-R');
  if (checkOnly) args.push('--check');
  args.push(patchPath);
  return git(root, args);
}

function run(argv) {
  const options = parseArgs(argv);
  const top = gitText(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const root = resolve(top);
  const gitDir = resolve(root, gitText(root, ['rev-parse', '--git-dir']).trim());
  const patchPath = join(gitDir, 'red-on-parent.patch');
  if (existsSync(patchPath)) {
    throw new Refusal(
      `${patchPath} exists: a previous run did not finish. Restore with: git apply --binary ${patchPath} && rm ${patchPath}`,
    );
  }
  assertNoUnmerged(root);
  const base = resolveBase(root, options.base);
  const { patch, files } = buildPatch(root, base, createTestMatcher(options.tests));
  if (files.length === 0) {
    throw new Refusal(`no non-test changes since ${base.slice(0, 12)}: nothing to set aside`);
  }
  writeFileSync(patchPath, patch);
  const check = applyPatch(root, patchPath, true, true);
  if (check.status !== 0) {
    rmSync(patchPath, { force: true });
    throw new Refusal(`cannot reverse-apply non-test changes: ${check.stderr.toString().trim()}`);
  }
  const before = snapshot(root);
  return { options, root, base, files, patchPath, before };
}

function execute({ options, root, base, files, patchPath, before }) {
  const reverse = applyPatch(root, patchPath, true, false);
  if (reverse.status !== 0) {
    applyPatch(root, patchPath, false, false);
    rmSync(patchPath, { force: true });
    throw new Refusal(`reverse-apply failed: ${reverse.stderr.toString().trim()}`);
  }
  console.error(
    `red-on-parent: base ${base.slice(0, 12)}, set aside ${files.length} non-test file(s): ${files.join(', ')}`,
  );

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    const forward = applyPatch(root, patchPath, false, false);
    if (forward.status !== 0) {
      console.error(
        `red-on-parent: RESTORE FAILED: ${forward.stderr.toString().trim()}\nrecover with: git apply --binary ${patchPath}`,
      );
      process.exitCode = 3;
      return;
    }
    const { changed, added } = diffSnapshots(before, snapshot(root));
    if (changed.length > 0) {
      console.error(
        `red-on-parent: TREE DIFFERS from the starting state after restore: ${changed.join(', ')}\npatch kept at ${patchPath}`,
      );
      process.exitCode = 3;
      return;
    }
    rmSync(patchPath, { force: true });
    if (added.length > 0) {
      console.error(`red-on-parent: command left new files: ${added.join(', ')}`);
    }
  };
  process.on('exit', restore);

  const [command, ...args] = options.command;
  const child = spawn(command, args, { cwd: process.cwd(), stdio: 'inherit', detached: true });
  let interrupted;
  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, () => {
      interrupted = signal;
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    });
  }
  child.on('error', (error) => {
    restore();
    console.error(`red-on-parent: cannot start ${command}: ${error.message}`);
    process.exitCode ||= 2;
    process.exit();
  });
  child.on('close', (code, signal) => {
    restore();
    if (process.exitCode === 3) process.exit(3);
    if (interrupted) {
      console.error(`red-on-parent: interrupted by ${interrupted}; changes restored`);
      process.exit(130);
    }
    const failed = code !== 0;
    if (failed) {
      console.error(
        `red-on-parent: RED (command failed on parent source: ${signal ?? `exit ${code}`}; test catches the bug)`,
      );
      process.exit(0);
    }
    console.error(
      'red-on-parent: GREEN (command passed on parent source; test does not catch the bug)',
    );
    process.exit(1);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    execute(run(process.argv.slice(2)));
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(`red-on-parent: ${error.message}`);
      process.exit(2);
    }
    throw error;
  }
}
