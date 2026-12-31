import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'run-parallel-gates.mjs');

function runCli(args, input = '') {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    input,
  });
}

test('parseManifest parses valid entries and ignores blank lines and comments', async () => {
  const { parseManifest } = await import('./run-parallel-gates.mjs');
  const tasks = parseManifest(`
# leading comment

Gate A :: echo alpha
  Gate B :: echo beta :: extra

`);
  assert.deepEqual(tasks, [
    { label: 'Gate A', command: 'echo alpha' },
    { label: 'Gate B', command: 'echo beta :: extra' },
  ]);
});

test('parseManifest fails closed on malformed or empty manifests', async () => {
  const { parseManifest } = await import('./run-parallel-gates.mjs');
  assert.throws(() => parseManifest(''), /empty/i);
  assert.throws(() => parseManifest('# only comments\n  \n'), /empty/i);
  assert.throws(() => parseManifest('missing separator'), /invalid manifest line/i);
  assert.throws(() => parseManifest(' :: echo no-label'), /invalid manifest line/i);
  assert.throws(() => parseManifest('No command ::   '), /invalid manifest line/i);
});

test('parseArgs validates concurrency and rejects unknown flags', async () => {
  const { parseArgs } = await import('./run-parallel-gates.mjs');
  assert.equal(parseArgs(['--concurrency', '3']).concurrency, 3);
  assert.equal(parseArgs(['--fail-fast']).failFast, true);
  assert.throws(() => parseArgs(['--concurrency', '0']), /concurrency/i);
  assert.throws(() => parseArgs(['--concurrency', 'abc']), /concurrency/i);
  assert.throws(() => parseArgs(['--unknown-flag']), /unknown/i);
});

test('runParallelGates executes tasks concurrently within the concurrency limit', async () => {
  const { runParallelGates } = await import('./run-parallel-gates.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-gates-'));
  try {
    const activeFile = path.join(tmpDir, 'active');
    const peakFile = path.join(tmpDir, 'peak');
    fs.writeFileSync(activeFile, '0');
    fs.writeFileSync(peakFile, '0');
    const workerScript = path.join(tmpDir, 'worker.mjs');
    fs.writeFileSync(
      workerScript,
      `
import fs from "node:fs";
const [activePath, peakPath, id] = process.argv.slice(2);
const inc = () => {
	const cur = Number(fs.readFileSync(activePath, "utf8")) + 1;
	fs.writeFileSync(activePath, String(cur));
	const peak = Number(fs.readFileSync(peakPath, "utf8"));
	if (cur > peak) fs.writeFileSync(peakPath, String(cur));
};
const dec = () => {
	const cur = Number(fs.readFileSync(activePath, "utf8")) - 1;
	fs.writeFileSync(activePath, String(cur));
};
inc();
setTimeout(() => {
	dec();
	console.log("done:" + id);
}, 120);
`,
    );

    const tasks = Array.from({ length: 4 }, (_, i) => ({
      label: `Task ${i + 1}`,
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(workerScript)} ${JSON.stringify(activeFile)} ${JSON.stringify(peakFile)} ${i + 1}`,
    }));

    const chunks = [];
    const summary = await runParallelGates(tasks, {
      concurrency: 2,
      writeOut: (s) => chunks.push(s),
      writeErr: (s) => chunks.push(s),
    });

    assert.equal(summary.ok, true);
    assert.equal(summary.passed, 4);
    assert.equal(summary.failed, 0);
    assert.equal(summary.skipped, 0);
    const peak = Number(fs.readFileSync(peakFile, 'utf8'));
    assert.ok(peak <= 2, `expected peak concurrency <= 2, got ${peak}`);
    assert.ok(peak >= 2, `expected parallel execution (peak >= 2), got ${peak}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI fails closed on non-zero exit code and reports all failing gates', () => {
  const manifest = [
    `Pass gate :: ${JSON.stringify(process.execPath)} -e "console.log('ok-pass')"`,
    `Fail gate A :: ${JSON.stringify(process.execPath)} -e "console.error('boom-a'); process.exit(2)"`,
    `Fail gate B :: ${JSON.stringify(process.execPath)} -e "console.error('boom-b'); process.exit(3)"`,
  ].join('\n');

  const res = runCli(['--concurrency', '2'], manifest);
  assert.equal(res.status, 1);
  const combined = `${res.stdout}\n${res.stderr}`;
  assert.match(combined, /Fail gate A/);
  assert.match(combined, /Fail gate B/);
  assert.match(combined, /boom-a/);
  assert.match(combined, /boom-b/);
});

test('CLI fails closed on signal-terminated gate', () => {
  const manifest = `Killed gate :: ${JSON.stringify(process.execPath)} -e "process.kill(process.pid, 'SIGTERM')"`;
  const res = runCli(['--concurrency', '1'], manifest);
  assert.equal(res.status, 1);
  const combined = `${res.stdout}\n${res.stderr}`;
  assert.match(combined, /Killed gate/);
});

test('CLI --fail-fast stops scheduling remaining tasks after a failure', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-gates-ff-'));
  try {
    const marker = path.join(tmpDir, 'ran-third');
    const manifest = [
      `First fail :: ${JSON.stringify(process.execPath)} -e "process.exit(1)"`,
      `Second :: ${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')"`,
    ].join('\n');

    const res = runCli(['--concurrency', '1', '--fail-fast'], manifest);
    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI fails closed on empty manifest or invalid arguments', () => {
  assert.equal(runCli(['--concurrency', '2'], '').status, 1);
  assert.equal(runCli(['--concurrency', '0'], 'A :: echo ok').status, 1);
  assert.equal(runCli(['--bogus'], 'A :: echo ok').status, 1);
});

test('ci.yml verify-core uses unified blobless checkout and parallel lint/typecheck/build', () => {
  const repoRoot = path.resolve(HERE, '../../..');
  const ci = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const verifyCore = ci.split('\n  verify-core:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  const checkoutMatches = verifyCore.match(/uses: actions\/checkout@/g) ?? [];
  assert.equal(checkoutMatches.length, 1, 'verify-core should have a single unified checkout step');
  assert.match(verifyCore, /filter: blob:none/);
  assert.match(
    verifyCore,
    /run-parallel-gates\.mjs --concurrency 3[\s\S]*Lint :: pnpm lint[\s\S]*Typecheck :: pnpm typecheck[\s\S]*Build :: pnpm build/,
  );
  assert.match(verifyCore, /- name: Warm diff blobs for blobless secret scan\n {8}env:/);
  const opsTests = ci.split('\n  ops-tests:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  assert.match(opsTests, /scripts\/ops\/ci\/run-parallel-gates\.test\.mjs/);
});
