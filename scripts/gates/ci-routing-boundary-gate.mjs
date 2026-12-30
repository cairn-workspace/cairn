#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_VITEST_SHARDS, classifyChanges } from '../ops/ci/classify-changes.mjs';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const DOC_POINTER = 'AGENTS.md';

const REQUIRED_CHANGE_OUTPUTS = [
  'has-code',
  'has-docs',
  'docs-only',
  'base-sha',
  'vitest-light',
  'vitest-scope',
  'vitest-shards',
  'needs-integration',
  'pr-integration',
  'heavy',
  'ops-tests',
  'tla-tlc',
  'native-client',
  'cross-os',
  'macos-cross-os',
  'windows-daemon',
  'nsh-native',
];

function extractJobBlock(ciYml, jobName) {
  return ciYml.split(`\n  ${jobName}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
}

export function checkCiRoutingBoundary(rootDir = DEFAULT_ROOT) {
  const violations = [];
  const ciPath = join(rootDir, '.github/workflows/ci.yml');
  const ssotPath = join(rootDir, 'scripts/ops/ci/classify-changes.mjs');

  if (!existsSync(ciPath)) {
    return { ok: false, violations: [`Missing .github/workflows/ci.yml (see ${DOC_POINTER})`] };
  }
  if (!existsSync(ssotPath)) {
    return {
      ok: false,
      violations: [`Missing scripts/ops/ci/classify-changes.mjs SSOT (see ${DOC_POINTER})`],
    };
  }

  const ciYml = readFileSync(ciPath, 'utf8');
  const changesBlock = extractJobBlock(ciYml, 'changes');
  const vitestLightBlock = extractJobBlock(ciYml, 'vitest-light');
  const checkBlock = ciYml.split('\n  check:')[1] ?? '';

  if (!changesBlock.includes('node scripts/ops/ci/classify-changes.mjs')) {
    violations.push(
      `changes job must delegate classification to scripts/ops/ci/classify-changes.mjs (see ${DOC_POINTER})`,
    );
  }
  if (/\b(?:ops_tests|vitest_light|native_client|tla_tlc)=/.test(changesBlock)) {
    violations.push(
      `changes job must not duplicate inline shell classification logic outside scripts/ops/ci/classify-changes.mjs (see ${DOC_POINTER})`,
    );
  }

  for (const outputName of REQUIRED_CHANGE_OUTPUTS) {
    if (!new RegExp(`^ {6}${outputName}:`, 'm').test(changesBlock)) {
      violations.push(
        `changes.outputs missing required output '${outputName}' (see ${DOC_POINTER})`,
      );
    }
  }

  if (!vitestLightBlock.includes('fromJSON(needs.changes.outputs.vitest-shards)')) {
    violations.push(
      `vitest-light matrix must consume fromJSON(needs.changes.outputs.vitest-shards) (see ${DOC_POINTER})`,
    );
  }

  for (const gatedOutput of [
    'vitest-light',
    'ops-tests',
    'tla-tlc',
    'native-client',
    'cross-os',
    'pr-integration',
  ]) {
    if (!checkBlock.includes(`needs.changes.outputs.${gatedOutput}`)) {
      violations.push(
        `check job must aggregate needs.changes.outputs.${gatedOutput} without silent skips (see ${DOC_POINTER})`,
      );
    }
  }

  const mgSample = classifyChanges(['apps/daemon/src/index.ts'], {
    repoRoot: rootDir,
    eventName: 'merge_group',
  });
  if (mgSample['vitest-scope'] !== 'all' || mgSample['vitest-shards'] !== '[1,2,3,4,5,6]') {
    violations.push(
      `merge_group must stay locked to vitest-scope=all and 6 shards (got scope=${mgSample['vitest-scope']} shards=${mgSample['vitest-shards']})`,
    );
  }

  for (const sample of [
    ['apps/server/src/index.ts'],
    ['apps/daemon/src/index.ts'],
    ['packages/shared/test/shell-env.test.ts'],
    ['package.json'],
  ]) {
    const out = classifyChanges(sample, { repoRoot: rootDir, eventName: 'pull_request' });
    const parsed = JSON.parse(out['vitest-shards']);
    if (!Array.isArray(parsed) || !ALLOWED_VITEST_SHARDS.includes(parsed.length)) {
      violations.push(
        `invalid vitest-shards ${out['vitest-shards']} for ${sample.join(',')} (allowed: ${ALLOWED_VITEST_SHARDS.join('/')})`,
      );
    }
  }

  const tlaOut = classifyChanges(['docs/tla/runtime/AccountPoolRotation.tla'], {
    repoRoot: rootDir,
    eventName: 'pull_request',
  });
  if (tlaOut['tla-tlc'] !== 'true' || tlaOut['ops-tests'] !== 'false') {
    violations.push(
      `docs/tla/ changes must trigger tla-tlc=true and ops-tests=false (got tla-tlc=${tlaOut['tla-tlc']} ops-tests=${tlaOut['ops-tests']})`,
    );
  }

  return { ok: violations.length === 0, violations };
}

const isEntrypoint =
  process.argv[1] &&
  existsSync(resolve(process.argv[1])) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const res = checkCiRoutingBoundary(DEFAULT_ROOT);
  if (!res.ok) {
    for (const msg of res.violations) {
      console.error(`[ci-routing-boundary-gate] FAIL: ${msg}`);
    }
    process.exit(1);
  }
  console.log('[ci-routing-boundary-gate] PASS');
}
