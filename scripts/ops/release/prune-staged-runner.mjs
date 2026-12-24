import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PRUNE_DIRS = new Set(['__tests__', 'test', 'tests', 'docs', 'example', 'examples']);
const PRUNE_SUFFIXES = [
  '.d.ts',
  '.d.mts',
  '.d.cts',
  '.d.ts.map',
  '.map',
  '.md',
  '.markdown',
  '.tsbuildinfo',
];

function shouldPruneFile(name) {
  const lower = name.toLowerCase();
  return PRUNE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function countFiles(rootDir) {
  const root = resolve(rootDir);
  if (!existsSync(root)) return 0;
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else total += 1;
    }
  }
  return total;
}

export function pruneStagedRunner(bundleDir) {
  const root = resolve(bundleDir);
  if (!existsSync(root)) throw new Error(`missing runner directory: ${root}`);
  let removedFiles = 0;
  let removedDirs = 0;

  const rootSrc = join(root, 'src');
  if (existsSync(rootSrc) && statSync(rootSrc).isDirectory()) {
    const count = countFiles(rootSrc);
    rmSync(rootSrc, { recursive: true, force: true });
    removedFiles += count;
    removedDirs += 1;
  }

  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (PRUNE_DIRS.has(entry.name)) {
          removedFiles += countFiles(full);
          rmSync(full, { recursive: true, force: true });
          removedDirs += 1;
        } else {
          stack.push(full);
        }
      } else if (shouldPruneFile(entry.name)) {
        rmSync(full, { force: true });
        removedFiles += 1;
      }
    }
  }
  return { removedFiles, removedDirs };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const target = process.argv[2];
  if (target === undefined) {
    console.error('usage: prune-staged-runner.mjs <runner dir>');
    process.exit(2);
  }
  const before = countFiles(target);
  const { removedFiles, removedDirs } = pruneStagedRunner(target);
  const after = countFiles(target);
  console.log(
    `pruned staged runner ${target}: removed ${removedFiles} files and ${removedDirs} dirs (${before} -> ${after} files)`,
  );
}
