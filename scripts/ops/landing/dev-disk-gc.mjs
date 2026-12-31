import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

export const DEFAULT_KEEP_PER_CRATE = 2;
export const DEFAULT_INCREMENTAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STALE_PROCESS_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_PREVIEW_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_TEMP_DIR_MAX_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_CARGO_MAX_BYTES = 16 * 1024 * 1024 * 1024;
export const DEFAULT_CARGO_TARGET_DIR = join(homedir(), '.cache', 'cairn-cargo-target');
export const DEFAULT_EPHEMERAL_WORKTREE_ROOT = join(homedir(), '.cache', 'cairn-worktrees');

const TEMP_DIR_PREFIXES = [
  'cairn-qa-nsh-verify-',
  'cairn-qa-nsh-',
  'cairn-qa-wt-',
  'cairn-macmini-verify-',
  'cairn-nsh-slot-',
  'cairn-native-target',
  'qa-',
];

export function isManagedTempDirName(name) {
  if (typeof name !== 'string' || name === '' || name === 'cairn-qa-macmini-nsh.lock') {
    return false;
  }
  return TEMP_DIR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function renderSystemdGcUnits({
  repoRoot,
  nodePath = process.execPath,
  intervalMinutes = 30,
}) {
  const resolvedRepo = resolve(repoRoot);
  const scriptPath = join(resolvedRepo, 'scripts', 'ops', 'landing', 'dev-disk-gc.mjs');
  const service = [
    '[Unit]',
    'Description=Cairn dev disk and ephemeral worktree GC',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${nodePath} ${scriptPath} --apply --repo-root ${resolvedRepo}`,
    '',
  ].join('\n');
  const timer = [
    '[Unit]',
    'Description=Run Cairn dev disk GC periodically',
    '',
    '[Timer]',
    'OnBootSec=5min',
    `OnUnitActiveSec=${intervalMinutes}min`,
    'Unit=cairn-dev-disk-gc.service',
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
  return { service, timer };
}

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_SECOND = 1000;
const HOURS_PER_DAY = 24;
const DEFAULT_PR_SCAN_LIMIT = 400;

const PROTECTED_PROC_RE =
  /Cairn Dev|nsh run|browsermcp|mac-oom-guard|\bclaude\b|\bcodex\b|cairn-runner|antigravity|fsmonitor--daemon/i;
const EPHEMERAL_DEV_PROC_RE =
  /http\.server|\bserve\.py\b|\bpreview\.mjs\b|vitest\/dist\/workers|cairn-oar-mcp-bridge|\bmini-relay\.mjs\b|vite\.js\s+--port|\.cairn\/workspaces\/[^/\s]+\/.*\btsx\b/i;

function isStrictlyInside(root, target) {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  return resolvedTarget.startsWith(`${resolvedRoot}${sep}`);
}

function measureDirBytes(dir) {
  let total = 0;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    total += measureDirBytes(join(dir, name));
  }
  return total;
}

function safeRemoveDir(root, target, dryRun) {
  if (!isStrictlyInside(root, target)) {
    throw new Error(`Refusing to remove path outside ${root}: ${target}`);
  }
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 0;
  const bytes = measureDirBytes(target);
  if (!dryRun) {
    rmSync(target, { recursive: true, force: true });
  }
  return bytes;
}

function safeRemoveEntry(root, target, dryRun) {
  if (!isStrictlyInside(root, target)) {
    throw new Error(`Refusing to remove path outside ${root}: ${target}`);
  }
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  const bytes = measureDirBytes(target);
  if (!dryRun) {
    rmSync(target, { recursive: true, force: true });
  }
  return bytes;
}

function collectCapCandidates(resolvedRoot, removedSet) {
  const candidates = [];
  for (const profileDir of listProfileDirs(resolvedRoot)) {
    const incSubdir = join(profileDir, 'incremental');
    if (existsSync(incSubdir)) {
      let entries = [];
      try {
        entries = readdirSync(incSubdir);
      } catch {}
      for (const name of entries) {
        const p = join(incSubdir, name);
        if (removedSet.has(p)) continue;
        let st;
        try {
          st = lstatSync(p);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        candidates.push({
          path: p,
          priority: 0,
          mtimeMs: newestMtimeMs(p),
          kind: 'incremental-cap',
        });
      }
    }
    const depsSubdir = join(profileDir, 'deps');
    if (existsSync(depsSubdir)) {
      let entries = [];
      try {
        entries = readdirSync(depsSubdir);
      } catch {}
      for (const name of entries) {
        const p = join(depsSubdir, name);
        if (removedSet.has(p)) continue;
        let st;
        try {
          st = lstatSync(p);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        candidates.push({ path: p, priority: 1, mtimeMs: newestMtimeMs(p), kind: 'deps-cap' });
      }
    }
    const buildSubdir = join(profileDir, 'build');
    if (existsSync(buildSubdir)) {
      let crates = [];
      try {
        crates = readdirSync(buildSubdir);
      } catch {}
      for (const crateName of crates) {
        const crateDir = join(buildSubdir, crateName);
        let hashes = [];
        try {
          hashes = readdirSync(crateDir);
        } catch {
          continue;
        }
        for (const hashName of hashes) {
          const p = join(crateDir, hashName);
          if (removedSet.has(p)) continue;
          let st;
          try {
            st = lstatSync(p);
          } catch {
            continue;
          }
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          candidates.push({
            path: p,
            priority: 2,
            mtimeMs: newestMtimeMs(p),
            kind: 'build-hash-cap',
          });
        }
      }
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.mtimeMs - b.mtimeMs);
  return candidates;
}

function listProfileDirs(buildDir) {
  const profiles = [];
  let topEntries;
  try {
    topEntries = readdirSync(buildDir);
  } catch {
    return profiles;
  }
  for (const name of topEntries) {
    const candidate = join(buildDir, name);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (
      existsSync(join(candidate, 'build')) ||
      existsSync(join(candidate, 'incremental')) ||
      existsSync(join(candidate, 'deps'))
    ) {
      profiles.push(candidate);
      continue;
    }
    let nestedEntries;
    try {
      nestedEntries = readdirSync(candidate);
    } catch {
      continue;
    }
    for (const sub of nestedEntries) {
      const nested = join(candidate, sub);
      let nestedStat;
      try {
        nestedStat = lstatSync(nested);
      } catch {
        continue;
      }
      if (nestedStat.isSymbolicLink() || !nestedStat.isDirectory()) continue;
      if (
        existsSync(join(nested, 'build')) ||
        existsSync(join(nested, 'incremental')) ||
        existsSync(join(nested, 'deps'))
      ) {
        profiles.push(nested);
      }
    }
  }
  return profiles;
}

function newestMtimeMs(dir) {
  let latest = 0;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  latest = stat.mtimeMs;
  if (!stat.isDirectory()) return latest;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return latest;
  }
  for (const name of entries) {
    const child = join(dir, name);
    let childStat;
    try {
      childStat = lstatSync(child);
    } catch {
      continue;
    }
    if (childStat.isSymbolicLink()) continue;
    if (childStat.mtimeMs > latest) latest = childStat.mtimeMs;
  }
  return latest;
}

export function pruneCargoBuildDir(buildDir, options = {}) {
  if (!isAbsolute(buildDir)) {
    throw new Error(`Cargo build dir must be an absolute path: ${buildDir}`);
  }
  const resolvedRoot = resolve(buildDir);
  if (!existsSync(resolvedRoot)) {
    return { freedBytes: 0, remainingBytes: 0, removedCount: 0, keptCount: 0, removed: [] };
  }
  const keepPerCrate = options.keepPerCrate ?? DEFAULT_KEEP_PER_CRATE;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_INCREMENTAL_MAX_AGE_MS;
  const dryRun = options.dryRun !== false;
  const nowMs = options.nowMs ?? Date.now();
  const maxBytes = options.maxBytes ?? DEFAULT_CARGO_MAX_BYTES;

  let freedBytes = 0;
  let removedCount = 0;
  let keptCount = 0;
  const removed = [];

  for (const profileDir of listProfileDirs(resolvedRoot)) {
    const buildSubdir = join(profileDir, 'build');
    if (existsSync(buildSubdir)) {
      let buildStat;
      try {
        buildStat = lstatSync(buildSubdir);
      } catch {
        buildStat = null;
      }
      if (buildStat && !buildStat.isSymbolicLink() && buildStat.isDirectory()) {
        let crates = [];
        try {
          crates = readdirSync(buildSubdir);
        } catch {}
        for (const crateName of crates) {
          const crateDir = join(buildSubdir, crateName);
          let crateStat;
          try {
            crateStat = lstatSync(crateDir);
          } catch {
            continue;
          }
          if (crateStat.isSymbolicLink() || !crateStat.isDirectory()) continue;
          let hashes = [];
          try {
            hashes = readdirSync(crateDir);
          } catch {
            continue;
          }
          const entries = [];
          for (const hashName of hashes) {
            const hashDir = join(crateDir, hashName);
            let hashStat;
            try {
              hashStat = lstatSync(hashDir);
            } catch {
              continue;
            }
            if (hashStat.isSymbolicLink() || !hashStat.isDirectory()) continue;
            entries.push({ path: hashDir, mtimeMs: newestMtimeMs(hashDir) });
          }
          entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
          keptCount += Math.min(keepPerCrate, entries.length);
          for (const stale of entries.slice(keepPerCrate)) {
            const bytes = safeRemoveDir(resolvedRoot, stale.path, dryRun);
            freedBytes += bytes;
            removedCount += 1;
            removed.push({ path: stale.path, bytes, kind: 'build-hash' });
          }
        }
      }
    }

    const incSubdir = join(profileDir, 'incremental');
    if (existsSync(incSubdir)) {
      let incStat;
      try {
        incStat = lstatSync(incSubdir);
      } catch {
        incStat = null;
      }
      if (incStat && !incStat.isSymbolicLink() && incStat.isDirectory()) {
        let incEntries = [];
        try {
          incEntries = readdirSync(incSubdir);
        } catch {}
        for (const name of incEntries) {
          const entryDir = join(incSubdir, name);
          let entryStat;
          try {
            entryStat = lstatSync(entryDir);
          } catch {
            continue;
          }
          if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
          const ageMs = nowMs - newestMtimeMs(entryDir);
          if (ageMs > maxAgeMs) {
            const bytes = safeRemoveDir(resolvedRoot, entryDir, dryRun);
            freedBytes += bytes;
            removedCount += 1;
            removed.push({ path: entryDir, bytes, kind: 'incremental' });
          } else {
            keptCount += 1;
          }
        }
      }
    }
  }

  const removedSet = new Set(removed.map((r) => r.path));
  let remainingBytes = dryRun
    ? Math.max(0, measureDirBytes(resolvedRoot) - freedBytes)
    : measureDirBytes(resolvedRoot);
  if (Number.isFinite(maxBytes) && maxBytes > 0 && remainingBytes > maxBytes) {
    for (const candidate of collectCapCandidates(resolvedRoot, removedSet)) {
      if (remainingBytes <= maxBytes) break;
      const bytes = safeRemoveEntry(resolvedRoot, candidate.path, dryRun);
      if (bytes <= 0 && dryRun) continue;
      freedBytes += bytes;
      remainingBytes = Math.max(0, remainingBytes - bytes);
      removedCount += 1;
      removed.push({ path: candidate.path, bytes, kind: candidate.kind });
      removedSet.add(candidate.path);
    }
  }

  return { freedBytes, remainingBytes, removedCount, keptCount, removed };
}

export function prunePreviewDir(previewDir, options = {}) {
  if (!isAbsolute(previewDir)) {
    throw new Error(`Preview dir must be an absolute path: ${previewDir}`);
  }
  const resolvedRoot = resolve(previewDir);
  if (!existsSync(resolvedRoot)) {
    return { freedBytes: 0, removedCount: 0, keptCount: 0, removed: [] };
  }
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_PREVIEW_MAX_AGE_MS;
  const dryRun = options.dryRun !== false;
  const nowMs = options.nowMs ?? Date.now();

  let freedBytes = 0;
  let removedCount = 0;
  let keptCount = 0;
  const removed = [];

  let entries = [];
  try {
    entries = readdirSync(resolvedRoot);
  } catch {
    return { freedBytes, removedCount, keptCount, removed };
  }
  for (const name of entries) {
    const entryDir = join(resolvedRoot, name);
    let stat;
    try {
      stat = lstatSync(entryDir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const ageMs = nowMs - newestMtimeMs(entryDir);
    if (ageMs > maxAgeMs) {
      const bytes = safeRemoveDir(resolvedRoot, entryDir, dryRun);
      freedBytes += bytes;
      removedCount += 1;
      removed.push({ path: entryDir, bytes });
    } else {
      keptCount += 1;
    }
  }
  return { freedBytes, removedCount, keptCount, removed };
}

function normalizeTmpVariants(rawPath) {
  const resolved = resolve(rawPath);
  const variants = [resolved];
  if (resolved.startsWith('/private/tmp/')) {
    variants.push(resolved.slice('/private'.length));
  } else if (resolved === '/private/tmp') {
    variants.push('/tmp');
  } else if (resolved.startsWith('/tmp/')) {
    variants.push(`/private${resolved}`);
  } else if (resolved === '/tmp') {
    variants.push('/private/tmp');
  }
  return variants;
}

function isOpenPath(entryPath, openSet) {
  if (openSet.size === 0) return false;
  for (const candidate of normalizeTmpVariants(entryPath)) {
    for (const openPath of openSet) {
      if (candidate === openPath || openPath.startsWith(`${candidate}${sep}`)) {
        return true;
      }
    }
  }
  return false;
}

function extractTmpPathsFromProcesses(processes) {
  const found = [];
  for (const proc of processes) {
    const command = proc?.command ?? '';
    for (const match of command.matchAll(/(\/(?:private\/)?tmp\/[^\s'"]+)/g)) {
      found.push(match[1]);
    }
  }
  return found;
}

export function pruneStaleTempDirs(targets, options = {}) {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TEMP_DIR_MAX_AGE_MS;
  const dryRun = options.dryRun !== false;
  const nowMs = options.nowMs ?? Date.now();
  const openSet = new Set();
  for (const p of options.openPaths ?? []) {
    if (typeof p === 'string' && p.length > 0) {
      for (const variant of normalizeTmpVariants(p)) {
        openSet.add(variant);
      }
    }
  }

  let freedBytes = 0;
  let removedCount = 0;
  let keptCount = 0;
  const removed = [];

  for (const target of targets ?? []) {
    if (typeof target?.path !== 'string' || !isAbsolute(target.path)) {
      throw new Error(`Temp dir root must be an absolute path: ${target?.path}`);
    }
    const resolvedRoot = resolve(target.path);
    if (!existsSync(resolvedRoot)) continue;
    let entries = [];
    try {
      entries = readdirSync(resolvedRoot);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (typeof target.match === 'function') {
        if (!target.match(name)) continue;
      } else if (target.match instanceof RegExp) {
        if (!target.match.test(name)) continue;
      }
      const entryPath = join(resolvedRoot, name);
      let stat;
      try {
        stat = lstatSync(entryPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (isOpenPath(entryPath, openSet)) {
        keptCount += 1;
        continue;
      }
      const ageMs = nowMs - newestMtimeMs(entryPath);
      if (ageMs > maxAgeMs) {
        const bytes = safeRemoveDir(resolvedRoot, entryPath, dryRun);
        freedBytes += bytes;
        removedCount += 1;
        removed.push({ path: entryPath, bytes });
      } else {
        keptCount += 1;
      }
    }
  }

  return { freedBytes, removedCount, keptCount, removed };
}

function extractReferencedPaths(command) {
  const paths = [];
  for (const match of command.matchAll(/(?:--directory|--socket)\s+(\/\S+)/g)) {
    paths.push(match[1]);
  }
  for (const match of command.matchAll(/\bpreview\.mjs\s+(\/\S+)/g)) {
    paths.push(match[1]);
  }
  for (const match of command.matchAll(/(\/\S*\.cairn\/workspaces\/[^/\s]+)/g)) {
    paths.push(match[1]);
  }
  return paths;
}

export function selectStaleDevProcesses(processes, options = {}) {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_PROCESS_MAX_AGE_MS;
  const selfPid = options.selfPid ?? process.pid;
  const sharedPreviewDir = options.sharedPreviewDir ?? join(homedir(), '.cairn', 'previews');
  const pathExists = options.pathExists ?? existsSync;
  const stale = [];

  for (const proc of processes) {
    if (!proc || proc.pid === selfPid || proc.ppid === selfPid) continue;
    const command = proc.command ?? '';
    if (!EPHEMERAL_DEV_PROC_RE.test(command)) continue;
    if (PROTECTED_PROC_RE.test(command)) continue;
    if (sharedPreviewDir && command.includes(sharedPreviewDir)) continue;

    const refs = extractReferencedPaths(command);
    const missingPath = refs.find((ref) => !pathExists(ref));
    if (missingPath) {
      stale.push({ ...proc, reason: 'missing-target-path', missingPath });
      continue;
    }
    if (typeof proc.ageMs === 'number' && proc.ageMs > maxAgeMs) {
      stale.push({ ...proc, reason: 'older-than-max-age' });
    }
  }
  return stale;
}

function parseElapsedMs(etime) {
  const trimmed = etime.trim();
  const daySplit = trimmed.split('-');
  const days = daySplit.length === 2 ? Number(daySplit[0]) : 0;
  const clockPart = daySplit.length === 2 ? daySplit[1] : daySplit[0];
  const parts = clockPart.split(':').map((value) => Number(value));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (parts.length === 3) [hours, minutes, seconds] = parts;
  else if (parts.length === 2) [minutes, seconds] = parts;
  else if (parts.length === 1) [seconds] = parts;
  return (
    (days * HOURS_PER_DAY + hours) * MS_PER_HOUR + minutes * MS_PER_MINUTE + seconds * MS_PER_SECOND
  );
}

function listProcesses() {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=,etime=,command='], { encoding: 'utf8' });
  const list = [];
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    list.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      ageMs: parseElapsedMs(match[3]),
      command: match[4],
    });
  }
  return list;
}

export function reapStaleDevProcesses(options = {}) {
  const dryRun = options.dryRun !== false;
  const processes = options.processes ?? listProcesses();
  const stale = selectStaleDevProcesses(processes, options);
  const reaped = [];
  const killFn = options.killFn ?? ((pid, signal) => process.kill(pid, signal));
  for (const proc of stale) {
    if (!dryRun) {
      try {
        killFn(proc.pid, 'SIGTERM');
      } catch {
        continue;
      }
    }
    reaped.push(proc);
  }
  return { reapedCount: reaped.length, reaped };
}

export function selectReclaimableWorktrees(worktrees) {
  const reclaimable = [];
  const kept = [];
  for (const wt of worktrees) {
    if (wt.active) {
      kept.push({ ...wt, reason: 'active-process' });
      continue;
    }
    if (wt.dirty > 0) {
      kept.push({ ...wt, reason: 'dirty' });
      continue;
    }
    if (wt.prState === 'OPEN') {
      kept.push({ ...wt, reason: 'open-pr' });
      continue;
    }
    if (wt.prState === 'MERGED' || wt.prState === 'CLOSED' || wt.isAncestor) {
      reclaimable.push(wt);
      continue;
    }
    kept.push({ ...wt, reason: 'unmerged-no-pr' });
  }
  return { reclaimable, kept };
}

export function loadPrStatesByBranch(repo, options = {}) {
  const execFileSyncFn = options.execFileSyncFn ?? execFileSync;
  const warn = options.warn ?? ((msg) => console.error(msg));
  const byBranch = new Map();
  const rank = { OPEN: 0, MERGED: 1, CLOSED: 2 };
  let raw;
  try {
    raw = execFileSyncFn(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repo,
        '--state',
        'all',
        '--limit',
        String(DEFAULT_PR_SCAN_LIMIT),
        '--json',
        'state,headRefName',
      ],
      { encoding: 'utf8' },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    warn(`[dev-disk-gc] warn: gh pr list unavailable, falling back to ancestor-only: ${msg}`);
    return byBranch;
  }
  for (const pr of JSON.parse(raw)) {
    const prev = byBranch.get(pr.headRefName);
    if (!prev || (rank[pr.state] ?? 3) < (rank[prev] ?? 3)) {
      byBranch.set(pr.headRefName, pr.state);
    }
  }
  return byBranch;
}

function inspectWorktrees({
  repoRoot,
  worktreesDir,
  repo,
  loadPrStatesFn = loadPrStatesByBranch,
  spawnSyncFn = spawnSync,
  warn,
}) {
  if (!existsSync(worktreesDir)) return [];
  const byBranch = loadPrStatesFn(repo, { warn });
  if (byBranch.size === 0) {
    try {
      spawnSyncFn('git', ['-C', repoRoot, 'fetch', 'origin', 'main', '--quiet'], {
        stdio: 'ignore',
        timeout: 15_000,
      });
    } catch {
      // Best-effort refresh when gh PR state lookup is unavailable.
    }
  }
  const psOutput = listProcesses()
    .filter((proc) => proc.pid !== process.pid && proc.ppid !== process.pid)
    .map((proc) => proc.command)
    .join('\n');
  const candidates = [];
  for (const name of readdirSync(worktreesDir).sort()) {
    const dir = join(worktreesDir, name);
    let stat;
    try {
      stat = lstatSync(dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    let branch = 'HEAD';
    let head = '';
    let dirty = 0;
    try {
      branch = execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
        encoding: 'utf8',
      });
      dirty = status.split('\n').filter((line) => line.trim().length > 0).length;
    } catch {
      dirty = 1;
    }
    const isAncestor =
      head.length > 0 &&
      spawnSyncFn('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', head, 'origin/main'])
        .status === 0;
    const prState = byBranch.get(branch) ?? byBranch.get(`land/${head}`) ?? null;
    candidates.push({
      name,
      path: dir,
      branch,
      dirty,
      active: psOutput.includes(dir),
      prState,
      isAncestor,
    });
  }
  return candidates;
}

export function reclaimMergedWorktrees(options = {}) {
  const repoRoot = options.repoRoot ?? join(homedir(), 'Code', 'cairn');
  const worktreesDir = options.worktreesDir ?? join(homedir(), 'Code', 'cairn-worktrees');
  const repo = options.repo ?? process.env.CAIRN_REPO ?? 'cairn-workspace/cairn';
  const dryRun = options.dryRun !== false;
  const skipSet = new Set((options.skipPaths ?? []).map((p) => resolve(p)));
  const candidates =
    options.candidates ??
    inspectWorktrees({
      repoRoot,
      worktreesDir,
      repo,
      loadPrStatesFn: options.loadPrStatesFn,
      spawnSyncFn: options.spawnSyncFn,
      warn: options.warn,
    });

  const eligible = [];
  const skippedCallers = [];
  for (const wt of candidates) {
    const resolvedWt = resolve(wt.path);
    const matchesSkip = [...skipSet].some(
      (skipPath) => skipPath === resolvedWt || skipPath.startsWith(`${resolvedWt}${sep}`),
    );
    if (matchesSkip) {
      skippedCallers.push({ ...wt, reason: 'skipped-caller' });
      continue;
    }
    eligible.push(wt);
  }

  const verdict = selectReclaimableWorktrees(eligible);
  const removeFn =
    options.removeFn ??
    ((wt) => {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', wt.path], {
        stdio: 'inherit',
      });
      if (wt.branch !== 'HEAD' && wt.branch !== 'main') {
        spawnSync('git', ['-C', repoRoot, 'branch', '-D', wt.branch], { stdio: 'ignore' });
      }
    });

  const reclaimed = [];
  if (!dryRun) {
    for (const wt of verdict.reclaimable) {
      removeFn(wt);
      reclaimed.push(wt);
    }
    if (reclaimed.length > 0 && !options.removeFn) {
      spawnSync('git', ['-C', repoRoot, 'worktree', 'prune'], { stdio: 'ignore' });
    }
  } else {
    reclaimed.push(...verdict.reclaimable);
  }

  return {
    reclaimed,
    kept: [...skippedCallers, ...verdict.kept],
  };
}

function parseArgs(argv) {
  const args = {
    dryRun: true,
    cargoOnly: false,
    procsOnly: false,
    keepPerCrate: DEFAULT_KEEP_PER_CRATE,
    maxCargoBytes: DEFAULT_CARGO_MAX_BYTES,
    maxAgeMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS,
    buildDir: process.env.CARGO_TARGET_DIR || DEFAULT_CARGO_TARGET_DIR,
    worktreesDir: join(homedir(), 'Code', 'cairn-worktrees'),
    repoRoot: join(homedir(), 'Code', 'cairn'),
    previewsDir: join(homedir(), '.cairn', 'previews'),
    repo: process.env.CAIRN_REPO ?? 'cairn-workspace/cairn',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--apply') args.dryRun = false;
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--cargo-only') args.cargoOnly = true;
    else if (token === '--procs-only') args.procsOnly = true;
    else if (token === '--keep-per-crate' && argv[i + 1]) {
      args.keepPerCrate = Math.max(1, Number(argv[i + 1]));
      i += 1;
    } else if (token === '--max-age-hours' && argv[i + 1]) {
      args.maxAgeMs = Math.max(1, Number(argv[i + 1])) * MS_PER_HOUR;
      i += 1;
    } else if (token === '--max-cargo-bytes' && argv[i + 1]) {
      args.maxCargoBytes = Math.max(0, Number(argv[i + 1]));
      i += 1;
    } else if (token === '--max-cargo-gb' && argv[i + 1]) {
      args.maxCargoBytes = Math.max(0, Number(argv[i + 1])) * BYTES_PER_GB;
      i += 1;
    } else if (token === '--build-dir' && argv[i + 1]) {
      args.buildDir = argv[i + 1];
      i += 1;
    } else if (token === '--worktrees-dir' && argv[i + 1]) {
      args.worktreesDir = argv[i + 1];
      i += 1;
    } else if (token === '--repo-root' && argv[i + 1]) {
      args.repoRoot = argv[i + 1];
      i += 1;
    } else if (token === '--previews-dir' && argv[i + 1]) {
      args.previewsDir = argv[i + 1];
      i += 1;
    } else if (token === '--repo' && argv[i + 1]) {
      args.repo = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

function formatMb(bytes) {
  return `${Math.round(bytes / BYTES_PER_MB)} MB`;
}

function runCli() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.dryRun ? 'dry-run' : 'apply';
  if (!args.procsOnly) {
    const cargoResult = pruneCargoBuildDir(args.buildDir, {
      keepPerCrate: args.keepPerCrate,
      maxBytes: args.maxCargoBytes,
      dryRun: args.dryRun,
    });
    console.log(
      `[dev-disk-gc] (${mode}) cargo build-dir: ${cargoResult.removedCount} stale entries (${formatMb(cargoResult.freedBytes)}), kept ${cargoResult.keptCount}`,
    );
    if (args.cargoOnly) return;
  }

  const processes = listProcesses();
  const procResult = reapStaleDevProcesses({
    dryRun: args.dryRun,
    maxAgeMs: args.maxAgeMs,
    sharedPreviewDir: args.previewsDir,
    processes,
  });
  console.log(`[dev-disk-gc] (${mode}) stale dev processes: ${procResult.reapedCount}`);
  for (const proc of procResult.reaped) {
    console.log(`  reap pid=${proc.pid} (${proc.reason}): ${proc.command.slice(0, 120)}`);
  }
  if (args.procsOnly) return;

  const previewResult = prunePreviewDir(args.previewsDir, {
    dryRun: args.dryRun,
    maxAgeMs: args.maxAgeMs,
  });
  console.log(
    `[dev-disk-gc] (${mode}) preview dirs: ${previewResult.removedCount} expired (${formatMb(previewResult.freedBytes)}), kept ${previewResult.keptCount}`,
  );

  const openTmpPaths = [process.cwd(), ...extractTmpPathsFromProcesses(processes)];
  const tempResult = pruneStaleTempDirs(
    [
      { path: '/tmp', match: isManagedTempDirName },
      { path: DEFAULT_EPHEMERAL_WORKTREE_ROOT, match: isManagedTempDirName },
    ],
    {
      dryRun: args.dryRun,
      maxAgeMs: DEFAULT_TEMP_DIR_MAX_AGE_MS,
      openPaths: openTmpPaths,
    },
  );
  console.log(
    `[dev-disk-gc] (${mode}) temp dirs: ${tempResult.removedCount} expired (${formatMb(tempResult.freedBytes)}), kept ${tempResult.keptCount}`,
  );

  const worktreeResult = reclaimMergedWorktrees({
    repoRoot: args.repoRoot,
    worktreesDir: args.worktreesDir,
    repo: args.repo,
    dryRun: args.dryRun,
    skipPaths: [process.cwd()],
  });
  console.log(
    `[dev-disk-gc] (${mode}) worktrees: ${worktreeResult.reclaimed.length} reclaimable, ${worktreeResult.kept.length} kept`,
  );
  for (const wt of worktreeResult.reclaimed) {
    console.log(`  reclaim: ${wt.name} (${wt.branch}, pr=${wt.prState ?? 'ancestor'})`);
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  runCli();
}
