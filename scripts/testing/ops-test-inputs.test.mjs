import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { opsTestsNeeded, prefixesFromReads, uncoveredReads } from './ops-test-inputs.mjs';

const CI = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const opsJob = CI.split('\n  ops-tests:\n')[1].split(/\n {2}[a-z][\w-]*:\n/)[0];

function needed(changed) {
  const result = spawnSync(
    process.execPath,
    [new URL('./ops-test-inputs.mjs', import.meta.url).pathname, 'needed'],
    {
      input: `${changed.join('\n')}\n`,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('deleting an e2e spec runs the ops tests, because the e2e ratchets read apps/web/e2e', () => {
  assert.equal(needed(['apps/web/e2e/chief-greeting-retry.spec.ts']), 'true');
  assert.equal(needed(['apps/web/src/components/Chat.tsx']), 'true');
  assert.equal(needed(['README.md']), 'false');
});

test('a change outside every path the ops tests read does not run them', () => {
  assert.equal(opsTestsNeeded(['site/index.html'], ['apps/web/e2e/']), false);
  assert.equal(opsTestsNeeded(['apps/web/e2e/a.spec.ts'], ['apps/web/e2e/']), true);
  assert.equal(opsTestsNeeded(['apps/new-app'], ['apps/*']), true);
  assert.equal(opsTestsNeeded(['apps/new-app/src/x.ts'], ['apps/*']), false);
  assert.equal(opsTestsNeeded(['pnpm-lock.yaml'], []), true);
});

test('the check fails for an ops test read outside the filter and names the test and path', (t) => {
  const reads = [
    { test: 'scripts/a.test.mjs', path: 'site/pricing.json', directory: false },
    { test: 'scripts/a.test.mjs', path: 'apps/web/e2e', directory: true },
  ];
  const bad = uncoveredReads(reads, ['apps/web/e2e/']);
  assert.deepEqual(bad, [{ test: 'scripts/a.test.mjs', path: 'site/pricing.json' }]);

  const dir = mkdtempSync(join(tmpdir(), 'ops-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '1.jsonl'), `${JSON.stringify(reads[0])}\n`);
  const run = spawnSync(
    process.execPath,
    [new URL('./ops-test-inputs.mjs', import.meta.url).pathname, 'check', dir],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /a\.test\.mjs reads site\/pricing\.json/);
});

test('reads collapse to directory prefixes', () => {
  assert.deepEqual(
    prefixesFromReads([
      { test: 't', path: 'apps/web/e2e/a.spec.ts', directory: false },
      { test: 't', path: 'apps/web/e2e/b.spec.ts', directory: false },
      { test: 't', path: 'knip.json', directory: false },
      { test: 't', path: 'apps', directory: true },
    ]),
    ['apps/*', 'apps/web/e2e/', 'knip.json'],
  );
});

test('every ops-tests job step that runs node --test traces reads, and the job ends with the coverage check', () => {
  const runs = opsJob.split('\n      - name: ').slice(1);
  const testSteps = runs.filter((step) => /run: node .*--test /.test(step));
  assert.ok(testSteps.length >= 3);
  for (const step of testSteps) {
    assert.match(step, /run: node --import=\.\/scripts\/testing\/ops-test-trace\.mjs --test /);
    assert.match(step, /CAIRN_OPS_TRACE_DIR: \$\{\{ runner\.temp \}\}\/ops-test-trace/);
  }
  assert.match(
    opsJob,
    /node scripts\/testing\/ops-test-inputs\.mjs check "\$RUNNER_TEMP\/ops-test-trace"\s*$/,
  );
});

test('the classify step decides ops-tests with the same filter', () => {
  assert.match(CI, /node scripts\/testing\/ops-test-inputs\.mjs needed/);
});
