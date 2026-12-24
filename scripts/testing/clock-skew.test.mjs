import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseClockSkewOffsetMs } from './clock-skew-preload.mjs';

const RUN_CLOCK_SKEW = resolve(import.meta.dirname, 'run-clock-skew.mjs');

test('parseClockSkewOffsetMs parses positive days and explicit ms offsets', () => {
  assert.equal(parseClockSkewOffsetMs({}), 0);
  assert.equal(parseClockSkewOffsetMs({ CAIRN_CLOCK_SKEW_DAYS: '30' }), 30 * 86_400_000);
  assert.equal(parseClockSkewOffsetMs({ CAIRN_CLOCK_SKEW_DAYS: '365' }), 365 * 86_400_000);
  assert.equal(parseClockSkewOffsetMs({ CAIRN_CLOCK_SKEW_MS: '5000' }), 5000);
});

test('clock skew shifts Date.now(), new Date(), and Date() while preserving instanceof Date and Date.UTC', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-clock-skew-'));
  try {
    const script = join(dir, 'probe.mjs');
    writeFileSync(
      script,
      `
import assert from 'node:assert/strict';
const realBefore = Number(process.env.REAL_NOW_MS);
const shiftedNow = Date.now();
const shiftedDate = new Date();
assert.ok(shiftedDate instanceof Date);
assert.equal(Date.UTC(2026, 0, 1), 1767225600000);
assert.equal(new Date(1767225600000).toISOString(), '2026-01-01T00:00:00.000Z');
const deltaDays = (shiftedNow - realBefore) / 86_400_000;
assert.ok(deltaDays >= 29.9 && deltaDays <= 30.1, 'expected ~30d skew, got ' + deltaDays);
assert.ok(Math.abs(shiftedDate.getTime() - shiftedNow) < 1000);
`,
    );
    execFileSync(
      process.execPath,
      [RUN_CLOCK_SKEW, '--days', '30', '--', process.execPath, script],
      {
        env: { ...process.env, REAL_NOW_MS: String(Date.now()) },
        stdio: 'pipe',
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('negative control: hardcoded reset timestamp (pre-fix quota-usage-recap pattern) passes today and fails under +30d/+365d skew', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-clock-skew-neg-'));
  try {
    const hardcodedSoon = new Date(Date.now() + 2 * 3600_000).toISOString();
    const brokenTest = join(dir, 'hardcoded-reset.test.mjs');
    writeFileSync(
      brokenTest,
      `
import assert from 'node:assert/strict';
import { test } from 'node:test';
test('hardcoded reset time stays in the future', () => {
  const resetAt = Date.parse(${JSON.stringify(hardcodedSoon)});
  assert.ok(resetAt > Date.now(), 'hardcoded resetAt expired under clock skew');
});
`,
    );
    const relativeTest = join(dir, 'relative-reset.test.mjs');
    writeFileSync(
      relativeTest,
      `
import assert from 'node:assert/strict';
import { test } from 'node:test';
test('relative reset time stays in the future', () => {
  const resetAt = Date.now() + 2 * 3600_000;
  assert.ok(resetAt > Date.now());
});
`,
    );

    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    execFileSync(process.execPath, ['--test', brokenTest], { env: childEnv, stdio: 'pipe' });

    for (const days of ['30', '365']) {
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [RUN_CLOCK_SKEW, '--days', days, '--', process.execPath, '--test', brokenTest],
            { env: childEnv, stdio: 'pipe' },
          ),
        undefined,
        `expected hardcoded-reset test to fail under +${days}d skew`,
      );
      execFileSync(
        process.execPath,
        [RUN_CLOCK_SKEW, '--days', days, '--', process.execPath, '--test', relativeTest],
        { env: childEnv, stdio: 'pipe' },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
