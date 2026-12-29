#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertGateScope, resolveRepoGateMin } from '../lib/gate-scope.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const INTEGRATION_DIR = join(REPO_ROOT, 'integration');
const INTEGRATION_TEST_DIR = join(INTEGRATION_DIR, 'test');

const SPEC_FILE_RE = /\.(spec|test)\.[cm]?[jt]sx?$/;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== 'node_modules') walk(path, out);
    } else if (SPEC_FILE_RE.test(entry)) {
      out.push(path);
    }
  }
  return out;
}

function run(cmd, args, cwd) {
  const started = Date.now();
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (res.error) {
    console.log(`[spec-parse-gate] FAIL: cannot spawn ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  return { res, seconds };
}

function dumpCaptured(output) {
  if (output.stdout) process.stdout.write(output.stdout);
  if (output.stderr) process.stderr.write(output.stderr);
}

const integrationSpecs = walk(INTEGRATION_TEST_DIR);
const minIntegrationSpecs = resolveRepoGateMin({
  targetDir: REPO_ROOT,
  envVar: 'SPEC_PARSE_MIN_INTEGRATION_SPECS',
  repoMin: 5,
});
assertGateScope(
  'spec-parse-gate',
  integrationSpecs.length,
  minIntegrationSpecs,
  'integration test files',
);

const integ = run('pnpm', ['exec', 'tsc', '--noEmit'], INTEGRATION_DIR);
if (integ.res.status !== 0) {
  dumpCaptured(integ.res);
  console.log(
    `[spec-parse-gate] FAIL: integration tsc rejected the tree (${integ.seconds}s). ` +
      'TS1xxx errors above are parse failures with file:line.',
  );
  console.error(
    `[spec-parse-gate] See docs/ops/verification-3-layer.md; re-run \`node scripts/gates/spec-parse-gate.mjs\``,
  );
  process.exit(1);
}
console.log(
  `[spec-parse-gate] integration/test: ${integrationSpecs.length} test files ` +
    `parsed clean by tsc (${integ.seconds}s)`,
);

console.log('[spec-parse-gate] PASS: every spec in integration/test parses.');
process.exit(0);
