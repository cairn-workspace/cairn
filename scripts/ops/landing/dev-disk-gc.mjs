import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

export const DEFAULT_KEEP_PER_CRATE = 2;
export const DEFAULT_INCREMENTAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BYTES_PER_MB = 1024 * 1024;
const DEFAULT_PR_SCAN_LIMIT = 400;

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
    if (existsSync(join(candidate, 'build')) || existsSync(join(candidate, 'incremental'))) {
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
      if (existsSync(join(nested, 'build')) || existsSync(join(nested, 'incremental'))) {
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
    return { freedBytes: 0, removedCount: 0, keptCount: 0, removed: [] };
  }
  const keepPerCrate = options.keepPerCrate ?? DEFAULT_KEEP_PER_CRATE;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_INCREMENTAL_MAX_AGE_MS;
  const dryRun = options.dryRun !== false;
  const nowMs = options.nowMs ?? Date.now();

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

  return { freedBytes, removedCount, keptCount, removed };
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

function loadPrStatesByBranch(repo) {
  const byBranch = new Map();
  const rank = { OPEN: 0, MERGED: 1, CLOSED: 2 };
  const raw = execFileSync(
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
  for (const pr of JSON.parse(raw)) {
    const prev = byBranch.get(pr.headRefName);
    if (!prev || (rank[pr.state] ?? 3) < (rank[prev] ?? 3)) {
      byBranch.set(pr.headRefName, pr.state);
    }
  }
  return byBranch;
}

function parseArgs(argv) {
  const args = {
    dryRun: true,
    cargoOnly: false,
    keepPerCrate: DEFAULT_KEEP_PER_CRATE,
    buildDir: join(homedir(), '.cargo', 'cairn-nsh-build'),
    worktreesDir: join(homedir(), 'Code', 'cairn-worktrees'),
    repoRoot: join(homedir(), 'Code', 'cairn'),
    repo: process.env.CAIRN_REPO ?? 'cairn-workspace/cairn',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--apply') args.dryRun = false;
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--cargo-only') args.cargoOnly = true;
    else if (token === '--keep-per-crate' && argv[i + 1]) {
      args.keepPerCrate = Math.max(1, Number(argv[i + 1]));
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

function inspectWorktrees(args) {
  if (!existsSync(args.worktreesDir)) return { reclaimable: [], kept: [] };
  const byBranch = loadPrStatesByBranch(args.repo);
  const psOutput = execFileSync('ps', ['-eo', 'command'], { encoding: 'utf8' });
  const candidates = [];
  for (const name of readdirSync(args.worktreesDir).sort()) {
    const dir = join(args.worktreesDir, name);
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
      spawnSync('git', ['-C', args.repoRoot, 'merge-base', '--is-ancestor', head, 'origin/main'])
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
  return selectReclaimableWorktrees(candidates);
}

function runCli() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.dryRun ? 'dry-run' : 'apply';
  const cargoResult = pruneCargoBuildDir(args.buildDir, {
    keepPerCrate: args.keepPerCrate,
    dryRun: args.dryRun,
  });
  console.log(
    `[dev-disk-gc] (${mode}) cargo build-dir: ${cargoResult.removedCount} stale entries (${formatMb(cargoResult.freedBytes)}), kept ${cargoResult.keptCount}`,
  );
  if (args.cargoOnly) return;

  const worktreeResult = inspectWorktrees(args);
  let removedWorktrees = 0;
  for (const wt of worktreeResult.reclaimable) {
    if (!args.dryRun) {
      execFileSync('git', ['-C', args.repoRoot, 'worktree', 'remove', '--force', wt.path], {
        stdio: 'inherit',
      });
      if (wt.branch !== 'HEAD' && wt.branch !== 'main') {
        spawnSync('git', ['-C', args.repoRoot, 'branch', '-D', wt.branch], { stdio: 'ignore' });
      }
      removedWorktrees += 1;
    }
  }
  if (!args.dryRun && removedWorktrees > 0) {
    spawnSync('git', ['-C', args.repoRoot, 'worktree', 'prune'], { stdio: 'ignore' });
  }
  console.log(
    `[dev-disk-gc] (${mode}) worktrees: ${worktreeResult.reclaimable.length} reclaimable, ${worktreeResult.kept.length} kept`,
  );
  for (const wt of worktreeResult.reclaimable) {
    console.log(`  reclaim: ${wt.name} (${wt.branch}, pr=${wt.prState ?? 'ancestor'})`);
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  runCli();
}
