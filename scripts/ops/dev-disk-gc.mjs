#!/usr/bin/env node

import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CARGO_BUILD_DIR = join(homedir(), '.cargo', 'cairn-nsh-build');
export const DEFAULT_KEEP_PER_CRATE = 2;
export const DEFAULT_INCREMENTAL_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

const FLAT_CRATE_HASH_RE = /^(.+)-([0-9a-f]{16})$/;

function measureDirBytes(dirPath) {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += measureDirBytes(full);
    else if (entry.isFile()) {
      try {
        total += lstatSync(full).size;
      } catch {}
    }
  }
  return total;
}

function listChildDirs(parentDir) {
  let entries;
  try {
    entries = readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const fullPath = join(parentDir, entry.name);
    try {
      const st = statSync(fullPath);
      result.push({ name: entry.name, path: fullPath, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return result;
}

function discoverProfileRoots(buildDir) {
  const roots = [];
  for (const level1 of listChildDirs(buildDir)) {
    const hasDirect =
      existsSync(join(level1.path, 'build')) || existsSync(join(level1.path, 'incremental'));
    if (hasDirect) {
      roots.push(level1.path);
      continue;
    }
    for (const level2 of listChildDirs(level1.path)) {
      if (existsSync(join(level2.path, 'build')) || existsSync(join(level2.path, 'incremental'))) {
        roots.push(level2.path);
      }
    }
  }
  return roots;
}

function pruneSortedGroup(items, keepCount, dryRun, removedOut, keptOut) {
  const sorted = [...items].sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  let reclaimed = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i];
    if (i < keepCount) {
      keptOut.push(entry.path);
      continue;
    }
    reclaimed += measureDirBytes(entry.path);
    if (!dryRun) rmSync(entry.path, { recursive: true, force: true });
    removedOut.push(entry.path);
  }
  return reclaimed;
}

export function pruneCargoBuildDir({
  buildDir = DEFAULT_CARGO_BUILD_DIR,
  keepPerCrate = DEFAULT_KEEP_PER_CRATE,
  incrementalMaxAgeMs = DEFAULT_INCREMENTAL_MAX_AGE_MS,
  dryRun = false,
  nowMs = Date.now(),
} = {}) {
  const resolvedBuildDir = resolve(buildDir);
  if (!existsSync(resolvedBuildDir)) {
    return {
      exists: false,
      buildDir: resolvedBuildDir,
      dryRun,
      removedBuildHashes: [],
      keptBuildHashes: [],
      removedIncrementalDirs: [],
      keptIncrementalDirs: [],
      reclaimedBytes: 0,
    };
  }
  const keepCount = Math.max(1, Number(keepPerCrate) || DEFAULT_KEEP_PER_CRATE);
  const removedBuildHashes = [];
  const keptBuildHashes = [];
  const removedIncrementalDirs = [];
  const keptIncrementalDirs = [];
  let reclaimedBytes = 0;
  for (const profileRoot of discoverProfileRoots(resolvedBuildDir)) {
    const buildSubdir = join(profileRoot, 'build');
    if (existsSync(buildSubdir)) {
      const flatGroups = new Map();
      for (const crateEntry of listChildDirs(buildSubdir)) {
        const flatMatch = FLAT_CRATE_HASH_RE.exec(crateEntry.name);
        const hashChildren = listChildDirs(crateEntry.path);
        if (flatMatch && hashChildren.length === 0) {
          const group = flatGroups.get(flatMatch[1]) ?? [];
          group.push(crateEntry);
          flatGroups.set(flatMatch[1], group);
        } else if (hashChildren.length > 0) {
          reclaimedBytes += pruneSortedGroup(
            hashChildren,
            keepCount,
            dryRun,
            removedBuildHashes,
            keptBuildHashes,
          );
        }
      }
      for (const group of flatGroups.values()) {
        reclaimedBytes += pruneSortedGroup(
          group,
          keepCount,
          dryRun,
          removedBuildHashes,
          keptBuildHashes,
        );
      }
    }
    const incrementalSubdir = join(profileRoot, 'incremental');
    if (existsSync(incrementalSubdir)) {
      for (const incEntry of listChildDirs(incrementalSubdir)) {
        if (nowMs - incEntry.mtimeMs > incrementalMaxAgeMs) {
          reclaimedBytes += measureDirBytes(incEntry.path);
          if (!dryRun) rmSync(incEntry.path, { recursive: true, force: true });
          removedIncrementalDirs.push(incEntry.path);
        } else {
          keptIncrementalDirs.push(incEntry.path);
        }
      }
    }
  }
  return {
    exists: true,
    buildDir: resolvedBuildDir,
    dryRun,
    removedBuildHashes,
    keptBuildHashes,
    removedIncrementalDirs,
    keptIncrementalDirs,
    reclaimedBytes,
  };
}

export function classifyReclaimableWorktrees(entries) {
  const reclaimable = [];
  const skipped = [];
  for (const entry of entries) {
    if (entry.isMain) {
      skipped.push({ ...entry, reclaimable: false, reason: 'main-worktree' });
      continue;
    }
    if (entry.isCurrent) {
      skipped.push({ ...entry, reclaimable: false, reason: 'current-worktree' });
      continue;
    }
    if (entry.dirty) {
      skipped.push({ ...entry, reclaimable: false, reason: 'dirty-worktree' });
      continue;
    }
    const prState = typeof entry.prState === 'string' ? entry.prState.toUpperCase() : null;
    if (prState === 'MERGED') {
      reclaimable.push({ ...entry, reclaimable: true, reason: 'pr-merged' });
      continue;
    }
    if (prState === 'CLOSED') {
      reclaimable.push({ ...entry, reclaimable: true, reason: 'pr-closed' });
      continue;
    }
    if (entry.mergedIntoMain) {
      reclaimable.push({ ...entry, reclaimable: true, reason: 'merged-into-main' });
      continue;
    }
    skipped.push({
      ...entry,
      reclaimable: false,
      reason: prState === 'OPEN' ? 'pr-open' : 'unmerged',
    });
  }
  return { reclaimable, skipped };
}

export function formatPostLandDiskHint({
  cargoResult = null,
  currentWorktreePath = null,
  mainWorktreePath = null,
} = {}) {
  const lines = [];
  if (
    cargoResult &&
    (cargoResult.removedBuildHashes.length > 0 || cargoResult.removedIncrementalDirs.length > 0)
  ) {
    const reclaimedMb = (cargoResult.reclaimedBytes / (1024 * 1024)).toFixed(1);
    lines.push(
      `[land] disk-gc: pruned ${cargoResult.removedBuildHashes.length} stale cargo build dir(s) and ${cargoResult.removedIncrementalDirs.length} aged incremental dir(s), reclaimed ${reclaimedMb} MB`,
    );
  }
  if (
    currentWorktreePath &&
    mainWorktreePath &&
    resolve(currentWorktreePath) !== resolve(mainWorktreePath)
  ) {
    lines.push(
      `[land] worktree: this linked lane worktree is now merged; reclaim disk with: git worktree remove "${currentWorktreePath}"`,
    );
  }
  return lines;
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    json: false,
    buildDir: DEFAULT_CARGO_BUILD_DIR,
    keepPerCrate: DEFAULT_KEEP_PER_CRATE,
    incrementalMaxAgeMs: DEFAULT_INCREMENTAL_MAX_AGE_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--build-dir' && argv[i + 1]) {
      opts.buildDir = argv[i + 1];
      i += 1;
    } else if (arg === '--keep' && argv[i + 1]) {
      opts.keepPerCrate = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg === '--incremental-days' && argv[i + 1]) {
      opts.incrementalMaxAgeMs = Number.parseFloat(argv[i + 1]) * 24 * 60 * 60 * 1000;
      i += 1;
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = pruneCargoBuildDir(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const mb = (result.reclaimedBytes / (1024 * 1024)).toFixed(1);
    const mode = opts.dryRun ? 'dry-run' : 'pruned';
    console.log(
      `[dev-disk-gc] ${mode}: buildDirs=${result.removedBuildHashes.length} incrementalDirs=${result.removedIncrementalDirs.length} reclaimed=${mb}MB (${result.buildDir})`,
    );
  }
}
