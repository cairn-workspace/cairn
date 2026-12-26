import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', '.git']);
const TEST_FILE_RE = /\.test\.tsx?$/;

export function parseShardSpec(spec) {
  const match = /^(\d+)\/(\d+)$/.exec(String(spec ?? '').trim());
  if (!match) {
    throw new Error(`Invalid shard spec "${spec}"; expected "<index>/<total>"`);
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    total < 1 ||
    index < 1 ||
    index > total
  ) {
    throw new Error(`Invalid shard spec "${spec}"; index must be between 1 and total`);
  }
  return { index, total };
}

export function discoverNshTestFiles(rootDir) {
  const root = resolve(rootDir);
  const out = [];
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(current, entry.name));
      } else if (TEST_FILE_RE.test(entry.name)) {
        out.push(relative(root, join(current, entry.name)).split(sep).join('/'));
      }
    }
  }
  walk(root);
  return out.sort();
}

export function loadTimingsMap(timingsPath) {
  if (!timingsPath || !existsSync(timingsPath)) return {};
  const parsed = JSON.parse(readFileSync(timingsPath, 'utf8'));
  const raw = parsed && typeof parsed === 'object' && parsed.timings ? parsed.timings : parsed;
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out[key] = value;
      }
    }
  }
  return out;
}

export function partitionByTiming(
  files,
  shardIndex,
  shardTotal,
  timings = {},
  defaultWeightMs = 3000,
  options = {},
) {
  const normalized = new Map();
  const byBasename = new Map();
  for (const [key, value] of Object.entries(timings)) {
    normalized.set(key.toLowerCase(), value);
    const base = basename(key).toLowerCase();
    if (!byBasename.has(base)) byBasename.set(base, value);
  }
  const weighted = [...files].sort().map((file) => {
    const exact = timings[file];
    const fallback = normalized.get(file.toLowerCase());
    const baseFallback = byBasename.get(basename(file).toLowerCase());
    const weight =
      typeof exact === 'number'
        ? exact
        : typeof fallback === 'number'
          ? fallback
          : typeof baseFallback === 'number'
            ? baseFallback
            : defaultWeightMs;
    return { file, weight: Math.max(1, Math.round(weight)) };
  });
  weighted.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));

  const rawOverhead = Number(options?.shard1OverheadMs ?? 0);
  const shard1OverheadMs =
    Number.isFinite(rawOverhead) && rawOverhead > 0 ? Math.round(rawOverhead) : 0;
  const bins = Array.from({ length: shardTotal }, (_, idx) => ({
    index: idx + 1,
    totalMs: idx === 0 ? shard1OverheadMs : 0,
    files: [],
  }));

  for (const item of weighted) {
    let best = bins[0];
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].totalMs < best.totalMs) {
        best = bins[i];
      }
    }
    best.files.push(item.file);
    best.totalMs += item.weight;
  }

  const chosen = bins[shardIndex - 1];
  return {
    files: chosen.files.sort(),
    estimatedMs: chosen.totalMs,
    allBinsMs: bins.map((b) => b.totalMs),
  };
}

export function pruneOtherShards(
  rootDir,
  shardIndex,
  shardTotal,
  timings = {},
  defaultWeightMs = 3000,
  options = {},
) {
  const root = resolve(rootDir);
  const allFiles = discoverNshTestFiles(root);
  const {
    files: kept,
    estimatedMs,
    allBinsMs,
  } = partitionByTiming(allFiles, shardIndex, shardTotal, timings, defaultWeightMs, options);
  const keptSet = new Set(kept);
  const removed = [];
  for (const file of allFiles) {
    if (!keptSet.has(file)) {
      unlinkSync(join(root, file));
      removed.push(file);
    }
  }
  return { kept, removed, estimatedMs, allBinsMs };
}

function parseArgs(argv) {
  const opts = {
    dir: 'apps/nsh',
    shard: '',
    timings: '',
    prune: false,
    list: false,
    shard1OverheadMs: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') opts.dir = argv[++i] ?? opts.dir;
    else if (arg === '--shard') opts.shard = argv[++i] ?? '';
    else if (arg === '--timings') opts.timings = argv[++i] ?? '';
    else if (arg === '--shard1-overhead-ms') {
      const parsed = Number.parseInt(argv[++i] ?? '0', 10);
      opts.shard1OverheadMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } else if (arg === '--prune') opts.prune = true;
    else if (arg === '--list') opts.list = true;
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const { index, total } = parseShardSpec(opts.shard);
  const timings = loadTimingsMap(opts.timings);
  if (opts.prune) {
    const res = pruneOtherShards(opts.dir, index, total, timings, 3000, {
      shard1OverheadMs: opts.shard1OverheadMs,
    });
    console.log(
      `[nsh-shard] shard ${index}/${total}: kept ${res.kept.length} test files (removed ${res.removed.length}), est ${(res.estimatedMs / 1000).toFixed(1)}s`,
    );
    return 0;
  }
  const files = discoverNshTestFiles(opts.dir);
  const res = partitionByTiming(files, index, total, timings, 3000, {
    shard1OverheadMs: opts.shard1OverheadMs,
  });
  if (opts.list) {
    for (const file of res.files) console.log(file);
    return 0;
  }
  console.log(
    JSON.stringify({
      shard: `${index}/${total}`,
      count: res.files.length,
      estimatedMs: res.estimatedMs,
    }),
  );
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
