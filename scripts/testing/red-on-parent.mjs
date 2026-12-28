import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeBase } from '../lib/diff-base.mjs';
import { spawnOwned } from './owned-process.mjs';

const USAGE =
  'usage: node scripts/testing/red-on-parent.mjs [--base <ref>] [--tests <glob>]... -- <test command...>';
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

function applyPatch(cwd, patchPath, reverse) {
  const args = ['apply', '--binary', '--whitespace=nowarn'];
  if (reverse) args.push('-R');
  args.push(patchPath);
  return git(cwd, args);
}

function prepare(argv) {
  const options = parseArgs(argv);
  const root = resolve(gitText(process.cwd(), ['rev-parse', '--show-toplevel']).trim());
  assertNoUnmerged(root);
  const base = resolveBase(root, options.base);
  const { patch, files } = buildPatch(root, base, createTestMatcher(options.tests));
  if (files.length === 0) {
    throw new Refusal(`no non-test changes since ${base.slice(0, 12)}: nothing to set aside`);
  }
  return { options, root, base, patch, files };
}

function overlayCallerTree(root, copy) {
  const tracked = gitText(root, ['diff', '--no-renames', '--binary', 'HEAD', '--']);
  if (tracked.length > 0) {
    const holder = dirname(copy);
    const path = join(holder, 'overlay.patch');
    writeFileSync(path, tracked);
    const run = applyPatch(copy, path, false);
    if (run.status !== 0) {
      throw new Refusal(`cannot copy uncommitted changes: ${run.stderr.toString().trim()}`);
    }
  }
  const untracked = splitNul(gitText(root, ['ls-files', '-z', '--others', '--exclude-standard']));
  for (const path of untracked) {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    cpSync(join(root, path), join(copy, path), { verbatimSymlinks: true });
  }
  const ignoredDirs = splitNul(
    gitText(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']),
  );
  for (const entry of ignoredDirs) {
    const path = entry.replace(/\/$/, '');
    if (path.split('/').at(-1) !== 'node_modules') continue;
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    symlinkSync(join(root, path), join(copy, path));
  }
}

function execute({ options, root, base, patch, files }) {
  let owned;
  let interrupted;
  let holder;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned || holder === undefined) return;
    cleaned = true;
    git(root, ['worktree', 'remove', '--force', join(holder, 'tree')]);
    rmSync(holder, { recursive: true, force: true });
    git(root, ['worktree', 'prune']);
  };
  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, () => {
      interrupted = signal;
      if (!owned) {
        cleanup();
        process.exit(130);
      }
      void owned.stop();
    });
  }
  process.on('exit', cleanup);

  holder = mkdtempSync(join(tmpdir(), 'red-on-parent-'));
  const copy = join(holder, 'tree');
  const add = git(root, ['worktree', 'add', '--detach', copy, 'HEAD']);
  if (add.status !== 0) {
    throw new Refusal(`cannot create throwaway copy: ${add.stderr.toString().trim()}`);
  }
  overlayCallerTree(root, copy);
  const patchPath = join(holder, 'non-test.patch');
  writeFileSync(patchPath, patch);
  const reverse = applyPatch(copy, patchPath, true);
  if (reverse.status !== 0) {
    throw new Refusal(`cannot reverse-apply non-test changes: ${reverse.stderr.toString().trim()}`);
  }
  console.error(
    `red-on-parent: base ${base.slice(0, 12)}, set aside ${files.length} non-test file(s) in a throwaway copy: ${files.join(', ')}`,
  );

  const [command, ...args] = options.command;
  const cwd = join(copy, relative(root, process.cwd()));
  owned = spawnOwned(command, args, { cwd, stdio: 'inherit', name: 'red-on-parent' });
  void owned.exited.then(({ code, signal, error }) => {
    cleanup();
    if (error || code === 127) {
      console.error(
        `red-on-parent: cannot start ${command}: ${error?.message ?? 'command not found'}`,
      );
      process.exit(2);
    }
    if (interrupted) {
      console.error(`red-on-parent: interrupted by ${interrupted}; throwaway copy removed`);
      process.exit(130);
    }
    if (code !== 0) {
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
    execute(prepare(process.argv.slice(2)));
  } catch (error) {
    if (error instanceof Refusal) {
      console.error(`red-on-parent: ${error.message}`);
      process.exit(2);
    }
    throw error;
  }
}
