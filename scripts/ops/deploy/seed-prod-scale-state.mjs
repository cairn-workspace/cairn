#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVerifyStackRunDir, seedProdScaleState } from './prod-scale-seed-lib.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');

function parseArgs(argv) {
  const opts = { json: false, turns: 50, deltasPerTurn: 99, failedRetryCount: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--turns' && argv[i + 1]) opts.turns = Number(argv[++i]);
    else if (arg === '--deltas-per-turn' && argv[i + 1]) opts.deltasPerTurn = Number(argv[++i]);
    else if (arg === '--failed-retries' && argv[i + 1]) opts.failedRetryCount = Number(argv[++i]);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const { runDir, dbPath } = resolveVerifyStackRunDir(REPO_ROOT, process.env);
const summary = seedProdScaleState({
  repoRoot: REPO_ROOT,
  dbPath,
  workBaseDir: path.join(runDir, 'seeded-repos'),
  turns: opts.turns,
  deltasPerTurn: opts.deltasPerTurn,
  failedRetryCount: opts.failedRetryCount,
});

if (opts.json) {
  console.log(JSON.stringify(summary));
} else {
  console.log(
    `[seed-prod-scale-state] seeded ${summary.streaming.totalRecords} messages (${summary.streaming.turns} turns), diverged branch (${summary.divergedBranch.behind} behind / ${summary.divergedBranch.ahead} ahead), and ${summary.retries.failedTodoIds.length}+1 retry chain in ${summary.dbPath}`,
  );
}
