#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILD_ROOT_PATTERN = /(?:%h|\$HOME|\/home\/[^/\s]+)\/deploy-build\/([^\s"'`]+)/g;
const UNTRACKED_TREE_DIRS = ['.venv/'];

export function referencedTreePaths(unitText) {
  const paths = new Set();
  for (const match of unitText.matchAll(BUILD_ROOT_PATTERN)) {
    const path = match[1];
    if (UNTRACKED_TREE_DIRS.some((dir) => path.includes(`/${dir}`) || path.startsWith(dir)))
      continue;
    paths.add(path.replace(/\/+$/, ''));
  }
  return [...paths];
}

export function missingTreePaths(unitDir, treeRoot) {
  const missing = [];
  for (const name of readdirSync(unitDir).sort()) {
    if (!/\.(service|timer)$/.test(name)) continue;
    for (const path of referencedTreePaths(readFileSync(join(unitDir, name), 'utf8'))) {
      if (!existsSync(join(treeRoot, path))) missing.push({ unit: name, path });
    }
  }
  return missing;
}

export const TEMPLATE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../infra/systemd/deploy-build',
);
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, unitDir = TEMPLATE_DIR, treeRoot = REPO_ROOT] = process.argv.slice(2);
  if (command !== 'check') {
    console.error('usage: host-units.mjs check [unit-dir] [tree-root]');
    process.exit(2);
  }
  const missing = missingTreePaths(unitDir, treeRoot);
  for (const { unit, path } of missing)
    console.error(`unit ${unit}: ${path} does not exist in ${treeRoot}`);
  process.exit(missing.length === 0 ? 0 : 1);
}
