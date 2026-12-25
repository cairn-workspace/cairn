import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadTimingsMap, parseShardSpec, partitionByTiming } from './nsh-test-shard.mjs';

const LIST_LINE_RE = /^\[[^\]]+\]\s+([^\s]+\.test\.[cm]?[jt]sx?)$/;

export function parseVitestListOutput(stdout) {
  const files = new Set();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const match = LIST_LINE_RE.exec(rawLine.trim());
    if (match) files.add(match[1]);
  }
  return [...files].sort();
}

export function selectBalancedVitestShard(files, shardIndex, shardTotal, timings = {}) {
  return partitionByTiming(files, shardIndex, shardTotal, timings, 400);
}

function discoverVitestFiles(env) {
  const stdout = execFileSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly'], {
    encoding: 'utf8',
    env,
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseVitestListOutput(stdout);
}

function parseArgs(argv) {
  const opts = { shard: '', timings: '', list: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--shard') opts.shard = argv[++i] ?? '';
    else if (arg === '--timings') opts.timings = argv[++i] ?? '';
    else if (arg === '--list') opts.list = true;
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const { index, total } = parseShardSpec(opts.shard);
  const env = { ...process.env, VITEST_PROJECT_SET: process.env.VITEST_PROJECT_SET || 'light' };
  const allFiles = discoverVitestFiles(env);
  if (allFiles.length === 0) {
    console.error('[vitest-shard] no test files discovered');
    return 1;
  }
  const timings = loadTimingsMap(opts.timings);
  const res = selectBalancedVitestShard(allFiles, index, total, timings);
  if (opts.list) {
    for (const file of res.files) console.log(file);
    return 0;
  }
  console.log(
    `[vitest-shard] shard ${index}/${total}: running ${res.files.length}/${allFiles.length} files, est ${(res.estimatedMs / 1000).toFixed(1)}s`,
  );
  if (res.files.length === 0) return 0;
  const run = spawnSync('pnpm', ['test', ...res.files], {
    stdio: 'inherit',
    env,
  });
  return run.status ?? 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
