#!/usr/bin/env node
// Integration gate for Cairn slices and self-developed tasks. Refuses to fast-forward the base
// branch unless the branch head is the gated head (or a clean rebase of it) and the gate passed.
// Usage: node scripts/ops/integrate-slice.mjs --slice <id> --branch <branch> [--base <ref>] [--dry-run]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isCleanRebaseOf } from './rebase-equivalence.mjs';

const INT_WT =
  process.env.CAIRN_INTEGRATE_WORKTREE ??
  '/home/xmon/Code/AgentProjects/cairn/.claude/worktrees/integration';
const STATE_HOME = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
const LOCK =
  process.env.CAIRN_INTEGRATE_LOCK ?? join(STATE_HOME, 'cairn-integration', 'integrate.lock');
const EVIDENCE = process.env.CAIRN_INTEGRATE_EVIDENCE ?? join(STATE_HOME, 'cairn', 'gate-evidence');
const DEFAULT_BASE = process.env.CAIRN_SHIP_BASE_BRANCH ?? 'integration/local';

const fail = (msg) => {
  console.log(JSON.stringify({ integrated: false, reason: msg }));
  process.exit(1);
};

let parsedArgs;
try {
  parsedArgs = parseArgs({
    options: {
      slice: { type: 'string' },
      branch: { type: 'string' },
      base: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });
} catch (error) {
  fail(`invalid arguments: ${error.message}`);
}

const { values } = parsedArgs;
if (!values.slice || !values.branch) {
  fail('usage: --slice <id> --branch <branch> [--base <ref>] [--dry-run]');
}
const baseRef = (values.base ?? DEFAULT_BASE).trim();
if (!baseRef) {
  fail('missing --base <ref>');
}
if (!existsSync(INT_WT)) {
  fail(`integration worktree does not exist: ${INT_WT}`);
}

const git = (...args) => {
  const r = spawnSync('git', ['-C', INT_WT, ...args], { encoding: 'utf8' });
  return {
    ok: r.status === 0,
    out: (r.stdout ?? '').trim(),
    err: (r.stderr ?? '').trim(),
  };
};

const e2ePath = join(EVIDENCE, values.slice, 'gate-e2e.json');
const gatePath = existsSync(e2ePath) ? e2ePath : join(EVIDENCE, values.slice, 'gate-review.json');
if (!existsSync(gatePath)) {
  fail(
    `missing ${e2ePath}: run e2e on the candidate head and record {result, head_sha, evidence} there`,
  );
}

let raw;
try {
  raw = JSON.parse(readFileSync(gatePath, 'utf8'));
} catch (error) {
  fail(`${gatePath} is not JSON: ${error.message}`);
}

const find = (node) => {
  if (node === null || typeof node !== 'object') return null;
  if (typeof node.verdict === 'string' && typeof node.head_sha === 'string') {
    return node;
  }
  if (typeof node.result === 'string' && typeof node.head_sha === 'string') {
    return {
      verdict: node.result.toLowerCase() === 'pass' ? 'PASS' : node.result,
      head_sha: node.head_sha,
    };
  }
  for (const value of Object.values(node)) {
    const hit =
      typeof value === 'string' && value.trim().startsWith('{')
        ? (() => {
            try {
              return find(JSON.parse(value));
            } catch {
              return null;
            }
          })()
        : find(value);
    if (hit) return hit;
  }
  return null;
};

const verdict = find(raw);
if (!verdict) fail(`${gatePath} has no object with verdict and head_sha`);
if (verdict.verdict.toUpperCase() !== 'PASS') {
  fail(`final verdict is ${verdict.verdict}, not PASS`);
}

const head = git('rev-parse', '--verify', `${values.branch}^{commit}`);
if (!head.ok) fail(`unknown branch ${values.branch}`);
const tested = git('rev-parse', '--verify', `${verdict.head_sha}^{commit}`);
if (!tested.ok) {
  fail(`reviewed head ${verdict.head_sha} is not a commit in this repo`);
}
if (
  head.out !== tested.out &&
  !isCleanRebaseOf({
    cwd: INT_WT,
    baseRef,
    testedSha: tested.out,
    headSha: head.out,
  })
) {
  fail(
    `branch head ${head.out.slice(0, 9)} is neither the reviewed head ${tested.out.slice(0, 9)} nor a clean rebase of it: rerun the gate (e2e) on the new head`,
  );
}
if (!git('merge-base', '--is-ancestor', baseRef, head.out).ok) {
  fail(`branch is not based on the current ${baseRef}: rebase, rerun tests, rerun this gate`);
}
if (values['dry-run']) {
  console.log(
    JSON.stringify({
      integrated: false,
      dryRun: true,
      wouldMerge: head.out,
      reviewed: tested.out,
    }),
  );
  process.exit(0);
}

mkdirSync(dirname(LOCK), { recursive: true });
const merged = spawnSync(
  'flock',
  ['-w', '900', LOCK, 'git', '-C', INT_WT, 'merge', '--ff-only', head.out],
  { encoding: 'utf8' },
);
if (merged.error?.code === 'ENOENT') {
  const direct = git('merge', '--ff-only', head.out);
  if (!direct.ok) {
    fail(`ff-only merge failed (integration moved?): ${direct.err || direct.out}`);
  }
} else if (merged.status !== 0) {
  fail(
    `ff-only merge failed (integration moved?): ${(merged.stderr || merged.stdout || '').trim()}`,
  );
}
console.log(
  JSON.stringify({
    integrated: true,
    integration_head: git('rev-parse', 'HEAD').out,
    reviewed: tested.out,
  }),
);
