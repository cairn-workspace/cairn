import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseGateTasks, runParallelGates } from './run-parallel-gates.mjs';

const SCRIPT = resolve(import.meta.dirname, 'run-parallel-gates.mjs');

test('parseGateTasks skips blanks/comments and rejects empty or malformed input', () => {
  const parsed = parseGateTasks(
    [
      '',
      '# header',
      '  Alpha :: echo a  ',
      'Beta :: echo b && echo c',
      'Annotate :: echo "::error::boom"',
    ].join('\n'),
  );
  assert.deepEqual(parsed, [
    { label: 'Alpha', command: 'echo a' },
    { label: 'Beta', command: 'echo b && echo c' },
    { label: 'Annotate', command: 'echo "::error::boom"' },
  ]);

  assert.throws(() => parseGateTasks('   \n# only comment\n'), /No gate tasks/);
  assert.throws(() => parseGateTasks('MissingSeparator'), /line 1/);
  assert.throws(() => parseGateTasks(' :: echo x'), /label must not be empty/);
  assert.throws(() => parseGateTasks('EmptyCmd ::   '), /command must not be empty/);
});

test('runParallelGates passes when all tasks succeed and passes env through', async () => {
  const logs = [];
  const errors = [];
  const summary = await runParallelGates(
    [
      { label: 'one', command: 'echo "val=$TEST_ENV_VAR"' },
      { label: 'two', command: 'true' },
    ],
    {
      concurrency: 2,
      env: { ...process.env, TEST_ENV_VAR: 'hello-world' },
      logger: (m) => logs.push(m),
      errorLogger: (m) => errors.push(m),
    },
  );
  assert.equal(summary.ok, true);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.results.length, 2);
  assert.equal(summary.failed.length, 0);
  assert.equal(errors.length, 0);
  assert.ok(logs.some((line) => line.includes('Ran 2/2 tasks')));
  assert.equal(summary.results[0].stdout.trim(), 'val=hello-world');
});

test('runParallelGates fails closed on exit error, signal, and pipefail while finishing siblings', async () => {
  const logs = [];
  const errors = [];
  const summary = await runParallelGates(
    [
      { label: 'good', command: 'sleep 0.1 && echo ok' },
      { label: 'exit-fail', command: 'echo out-msg; echo err-msg >&2; exit 7' },
      { label: 'pipefail', command: 'false | true' },
      { label: 'signal', command: 'kill -TERM $$' },
    ],
    {
      concurrency: 4,
      logger: (m) => logs.push(m),
      errorLogger: (m) => errors.push(m),
    },
  );
  assert.equal(summary.ok, false);
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.results.length, 4);
  assert.deepEqual(
    summary.failed.map((f) => f.label),
    ['exit-fail', 'pipefail', 'signal'],
  );
  const combinedErrors = errors.join('\n');
  assert.match(combinedErrors, /exit-fail/);
  assert.match(combinedErrors, /out-msg/);
  assert.match(combinedErrors, /err-msg/);
  assert.match(combinedErrors, /pipefail/);
  assert.match(combinedErrors, /signal/);
});

test('runParallelGates respects concurrency limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'parallel-gates-cap-'));
  try {
    const task = (name) => ({
      label: name,
      command: `touch "${dir}/${name}.lock" && sleep 0.15 && count=$(ls -1 "${dir}" | wc -l | tr -d ' ') && echo "$count" && rm -f "${dir}/${name}.lock"`,
    });
    const summary = await runParallelGates([task('a'), task('b'), task('c'), task('d')], {
      concurrency: 2,
      logger: () => {},
      errorLogger: () => {},
    });
    assert.equal(summary.ok, true);
    assert.deepEqual(readdirSync(dir), []);
    const counts = summary.results.map((r) => Number(r.stdout.trim()));
    assert.ok(
      counts.every((c) => c >= 1 && c <= 2),
      `expected peak concurrency <= 2, saw counts=${JSON.stringify(counts)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI reads stdin heredoc and exits 0 on pass, 1 on failure or empty input', () => {
  const pass = spawnSync(process.execPath, [SCRIPT, '--concurrency', '2'], {
    input: 'first :: echo 1\nsecond :: echo 2\n',
    encoding: 'utf8',
  });
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /Ran 2\/2 tasks/);

  const fail = spawnSync(process.execPath, [SCRIPT, '--concurrency', '2'], {
    input: 'pass :: echo ok\nboom :: echo nope >&2 && exit 3\n',
    encoding: 'utf8',
  });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /boom/);
  assert.match(fail.stderr, /nope/);

  const empty = spawnSync(process.execPath, [SCRIPT], {
    input: '# empty\n\n',
    encoding: 'utf8',
  });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /No gate tasks/);
});
