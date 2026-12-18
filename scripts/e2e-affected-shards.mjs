#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeBase } from './diff-base.mjs';
import {
  E2E_PREFIX,
  listSpecs,
  narrowPreflightFallbackSelection,
  selectSpecs,
} from './e2e-affected-rules.mjs';

export const MAX_E2E_AFFECTED_SHARDS = 8;

export function shardsForSpecCount(count) {
  if (count <= 0) return [];
  if (count <= 6) return [1];
  if (count <= 16) return [1, 2];
  if (count <= 28) return [1, 2, 3];
  if (count <= 40) return [1, 2, 3, 4];
  if (count <= 52) return [1, 2, 3, 4, 5];
  if (count <= 64) return [1, 2, 3, 4, 5, 6];
  if (count <= 76) return [1, 2, 3, 4, 5, 6, 7];
  return [1, 2, 3, 4, 5, 6, 7, 8];
}

function changedPathsFromGit(repoRoot, target) {
  if (!target || /^0{40}$/.test(target)) return ['package.json'];
  const base = mergeBase(repoRoot, target);
  if (!base) return ['package.json'];
  const res = spawnSync('git', ['diff', '--name-only', '-z', `${base}..HEAD`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) return ['package.json'];
  return res.stdout.split('\0').filter(Boolean);
}

export function computeAffectedShards({
  repoRoot = resolve(import.meta.dirname, '..'),
  base = process.env.PREPUSH_BASE_SHA || 'origin/main',
  paths = null,
  fallbackCore = process.env.E2E_AFFECTED_FALLBACK_CORE === '1',
} = {}) {
  if (!existsSync(join(repoRoot, E2E_PREFIX))) {
    return { available: false, count: 1, shards: [1] };
  }
  const allSpecs = listSpecs(repoRoot);
  if (allSpecs.length === 0) {
    return { available: false, count: 1, shards: [1] };
  }
  const changed = paths ?? changedPathsFromGit(repoRoot, base);
  const { full, selection: baseSelection } = selectSpecs({
    paths: changed,
    allSpecs,
    repoRoot,
    dependencies: () => ({ specs: null, why: 'dependency file changed' }),
    i18n: () => ({ specs: null, why: 'i18n/en.ts changed' }),
    workspace: () => (path) =>
      path.startsWith('packages/')
        ? { specs: null, why: 'workspace package changed' }
        : { specs: [], why: 'outside the web e2e surface' },
    warn: () => {},
  });
  const { selection } = narrowPreflightFallbackSelection({
    full,
    selection: baseSelection,
    paths: changed,
    allSpecs,
    fallbackCore,
    warn: () => {},
  });
  const count = selection.length;
  return {
    available: true,
    count,
    shards: shardsForSpecCount(count),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  let base = process.env.PREPUSH_BASE_SHA || 'origin/main';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) {
      base = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--base=')) {
      base = argv[i].slice('--base='.length);
    }
  }
  const result = computeAffectedShards({ base });
  console.log(`available=${result.available}`);
  console.log(`count=${result.count}`);
  console.log(
    `shards=${JSON.stringify(result.shards.length > 0 ? result.shards : [1]).replaceAll(',', ', ')}`,
  );
}
