#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TREE_ROOT_PATTERN =
  /(?:%h|\$HOME|\/home\/[^/\s]+)\/(?:deploy-build|cairn-eval\/repo)\/([^\s"'`]+)/g;
const UNTRACKED_TREE_DIRS = ['.venv/'];

export function referencedTreePaths(unitText) {
  const paths = new Set();
  for (const match of unitText.matchAll(TREE_ROOT_PATTERN)) {
    const path = match[1];
    if (UNTRACKED_TREE_DIRS.some((dir) => path.includes(`/${dir}`) || path.startsWith(dir)))
      continue;
    paths.add(path.replace(/\/+$/, ''));
  }
  return [...paths];
}

export const EVAL_UNITS = [
  'cairn-agent-soak.service',
  'cairn-agent-soak.timer',
  'cairn-code-exam-harvest-weekly.service',
  'cairn-code-exam-harvest-weekly.timer',
  'cairn-desktop-idle.service',
  'cairn-desktop-idle.timer',
  'cairn-self-use-checkout.service',
  'cairn-self-use-scorecard.service',
  'cairn-self-use-scorecard.timer',
  'cairn-self-use-weekly.service',
  'cairn-self-use-weekly.timer',
  'cairn-unknown-bugs-nightly.service',
  'cairn-unknown-bugs-nightly.timer',
];

export function groupUnits(group, treeRoot = REPO_ROOT) {
  const systemd = join(treeRoot, 'infra/systemd');
  if (group === 'eval') return EVAL_UNITS.map((name) => join(systemd, name));
  if (group === 'deploy-build') {
    const dir = join(systemd, 'deploy-build');
    return readdirSync(dir)
      .filter((name) => /\.(service|timer)$/.test(name))
      .sort()
      .map((name) => join(dir, name));
  }
  throw new Error(`unknown host unit group ${group}`);
}

export function unregisteredTreeUnits(treeRoot = REPO_ROOT) {
  const registered = new Set(EVAL_UNITS);
  const systemd = join(treeRoot, 'infra/systemd');
  return readdirSync(systemd)
    .filter((name) => /\.(service|timer)$/.test(name) && !registered.has(name))
    .filter((name) => referencedTreePaths(readFileSync(join(systemd, name), 'utf8')).length > 0);
}

export function missingTreePaths(unitDir, treeRoot) {
  const files = readdirSync(unitDir)
    .filter((name) => /\.(service|timer)$/.test(name))
    .sort()
    .map((name) => join(unitDir, name));
  return missingForUnits(files, treeRoot);
}

export function missingForUnits(files, treeRoot) {
  const missing = [];
  for (const file of files) {
    const name = basename(file);
    for (const path of referencedTreePaths(readFileSync(file, 'utf8'))) {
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
  const [command, group, treeRoot = REPO_ROOT] = process.argv.slice(2);
  const groups = group === 'all' ? ['deploy-build', 'eval'] : [group];
  if (!['check', 'list'].includes(command) || !group) {
    console.error('usage: host-units.mjs check|list <deploy-build|eval|all> [tree-root]');
    process.exit(2);
  }
  const files = groups.flatMap((name) => groupUnits(name, treeRoot));
  if (command === 'list') {
    console.log(files.join('\n'));
    process.exit(0);
  }
  const missing = missingForUnits(files, treeRoot);
  for (const { unit, path } of missing)
    console.error(`unit ${unit}: ${path} does not exist in ${treeRoot}`);
  process.exit(missing.length === 0 ? 0 : 1);
}
