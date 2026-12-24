#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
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
  'cairn-self-use-scorecard.service',
  'cairn-self-use-scorecard.timer',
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

export const MANAGED_MARKER_PREFIX = '# Managed-by: cairn-host-units group=';

export function managedMarker(group) {
  return `${MANAGED_MARKER_PREFIX}${group}`;
}

const LEGACY_GROUP_ROOT_PATTERNS = {
  'deploy-build': /(?:%h|\$HOME|\/home\/[^/\s]+)\/deploy-build\//,
  eval: /(?:%h|\$HOME|\/home\/[^/\s]+)\/cairn-eval\/repo\//,
};

function parseManagedGroup(unitText) {
  const match = unitText.match(/^# Managed-by: cairn-host-units group=(\S+)\s*$/m);
  return match ? match[1] : null;
}

function timerTargetService(timerName, unitText) {
  const match = unitText.match(/^Unit=(\S+)\s*$/m);
  if (match) return match[1];
  return `${timerName.slice(0, -'.timer'.length)}.service`;
}

function sortTimersFirst(names) {
  return [...new Set(names)].sort((a, b) => {
    const aTimer = a.endsWith('.timer') ? 0 : 1;
    const bTimer = b.endsWith('.timer') ? 0 : 1;
    if (aTimer !== bTimer) return aTimer - bTimer;
    return a.localeCompare(b);
  });
}

export function staleUnits(unitDir, group, treeRoot = REPO_ROOT) {
  const legacyRoot = LEGACY_GROUP_ROOT_PATTERNS[group];
  if (!legacyRoot) throw new Error(`unknown host unit group ${group}`);
  if (!existsSync(unitDir)) return [];
  const current = new Set(groupUnits(group, treeRoot).map((file) => basename(file)));
  const candidates = readdirSync(unitDir)
    .filter((name) => /\.(service|timer)$/.test(name))
    .sort();
  const staleServices = new Set();
  const stale = new Set();
  const unmarkedTimers = [];

  for (const name of candidates) {
    if (current.has(name)) continue;
    const text = readFileSync(join(unitDir, name), 'utf8');
    const managedGroup = parseManagedGroup(text);
    if (managedGroup !== null) {
      if (managedGroup === group) {
        stale.add(name);
        if (name.endsWith('.service')) staleServices.add(name);
      }
      continue;
    }
    if (name.endsWith('.service') && legacyRoot.test(text)) {
      stale.add(name);
      staleServices.add(name);
    } else if (name.endsWith('.timer')) {
      unmarkedTimers.push({ name, text });
    }
  }

  for (const { name, text } of unmarkedTimers) {
    if (staleServices.has(timerTargetService(name, text))) {
      stale.add(name);
    }
  }

  return sortTimersFirst(stale);
}

export const TEMPLATE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../infra/systemd/deploy-build',
);
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  const [command, group, third, fourth] = process.argv.slice(2);
  if (command === 'prune-list') {
    if (!group || !third) {
      console.error(
        'usage: host-units.mjs prune-list <deploy-build|eval|all> <unit-dir> [tree-root]',
      );
      process.exit(2);
    }
    const groups = group === 'all' ? ['deploy-build', 'eval'] : [group];
    const treeRoot = fourth ?? REPO_ROOT;
    const toPrune = sortTimersFirst(groups.flatMap((name) => staleUnits(third, name, treeRoot)));
    if (toPrune.length > 0) console.log(toPrune.join('\n'));
    process.exit(0);
  }
  const treeRoot = third ?? REPO_ROOT;
  const groups = group === 'all' ? ['deploy-build', 'eval'] : [group];
  if (!['check', 'list'].includes(command) || !group) {
    console.error(
      'usage: host-units.mjs check|list <deploy-build|eval|all> [tree-root] | prune-list <deploy-build|eval|all> <unit-dir> [tree-root]',
    );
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
