import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { findTestHabits, isTestFile } from './test-habits-ratchet.mjs';

const habits = (text) => findTestHabits(text, 'a.test.ts').map((one) => one.habit);

for (const [name, line] of [
  ['a page that waits', 'await page.waitForTimeout(500);'],
  ['a promise that waits', 'await new Promise((resolve) => setTimeout(resolve, 50));'],
  ['a computed wait', 'await sleep(2 * 1000);'],
  ['the timers/promises form', 'await setTimeout(20);'],
]) {
  test(`${name} is found, and only there`, () => {
    assert.deepEqual(habits(line), ['fixedWait']);
    assert.deepEqual(habits(`// ${line}`), []);
  });
}

test('styleValue and sourceText are no longer flagged', () => {
  assert.deepEqual(
    habits(`
      expect(row).toHaveClass('bg-red');
      await expect(row).toHaveCSS('width', '12px');
      getComputedStyle(row);
      readFileSync(join(root, 'src/routes/core.ts'), 'utf8');
      readFile(join(root, 'src', 'core.ts'));
    `),
    [],
  );
});

test('waiting for a condition and a tick are fine', () => {
  assert.deepEqual(
    habits(`
      await vi.waitFor(() => expect(done).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const timer = setTimeout(() => fail('too slow'), 1000);
    `),
    [],
  );
});

test('repository rules in scripts/gates are excluded', () => {
  assert.equal(isTestFile('scripts/gates/x.test.mjs'), false);
  assert.equal(isTestFile('apps/server/test/x.test.ts'), true);
  assert.equal(isTestFile('apps/server/src/x.ts'), false);
});

test('advisory mode exits 0 without a baseline file; --strict and --diff catch added fixedWait', () => {
  const gateScript = resolve(import.meta.dirname, 'test-habits-ratchet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'cairn-habits-neg-'));
  try {
    mkdirSync(join(root, 'apps/server/test'), { recursive: true });
    const sampleFile = join(root, 'apps/server/test/sample.test.ts');
    writeFileSync(sampleFile, 'export const ok = true;\n');
    execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'pipe' });

    const runGate = (extra = []) =>
      execFileSync(process.execPath, [gateScript, '--root', root, '--min-files', '1', ...extra], {
        stdio: 'pipe',
        encoding: 'utf8',
      });

    // Clean repo passes both modes.
    assert.match(runGate(), /\(advisory\)/);
    assert.match(runGate(['--strict']), /\(strict\)/);

    // Adding a fixedWait: advisory still exits 0, --strict and --diff fail with exit 1.
    writeFileSync(sampleFile, 'export const ok = true;\nawait page.waitForTimeout(250);\n');
    assert.match(runGate(), /fixedWait=1 reentrantMockWait=0 \(advisory\)/);
    assert.throws(() => runGate(['--strict']), 'expected --strict to fail on fixedWait');
    assert.throws(() => runGate(['--diff', 'HEAD']), 'expected --diff to fail on added fixedWait');

    // Removing the fixedWait restores green.
    writeFileSync(sampleFile, 'export const ok = true;\n');
    assert.match(runGate(['--strict']), /fixedWait=0 reentrantMockWait=0 \(strict\)/);
    assert.match(runGate(['--diff', 'HEAD']), /addedFixedWait=0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reentrant waitFor/waitUntil inside openApp modules mocks is flagged while test-body waits pass', () => {
  assert.deepEqual(
    habits(`
      const app = await openApp('../../App.tsx', {
        modules: {
          'nsh/updater': { downloadUpdate: async () => { await app.waitFor('sidebar-update-downloading'); } },
          'cairn/native': wrap({ launch: async () => { await app.waitUntil(() => true); } }),
        },
      });
      await app.waitFor('sidebar-update-btn');
      await app.waitUntil(() => app.shows('sidebar'));
    `),
    ['reentrantMockWait', 'reentrantMockWait'],
  );
});

test('reentrantMockWait fails default scan immediately and clears once replaced with deferred Promise', () => {
  const gateScript = resolve(import.meta.dirname, 'test-habits-ratchet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'cairn-habits-reentrant-'));
  try {
    mkdirSync(join(root, 'apps/nsh/test/connectivity'), { recursive: true });
    const sampleFile = join(root, 'apps/nsh/test/connectivity/Sample.test.tsx');
    writeFileSync(
      sampleFile,
      "const app = await openApp('../../App.tsx', { modules: { 'nsh/updater': { downloadUpdate: async () => { await app.waitFor('x'); } } } });\n",
    );
    execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'pipe' });
    const runGate = () =>
      execFileSync(process.execPath, [gateScript, '--root', root, '--min-files', '1'], {
        stdio: 'pipe',
        encoding: 'utf8',
      });
    assert.throws(() => runGate(), /reentrantMockWait/);
    writeFileSync(
      sampleFile,
      "let release!: () => void;\nconst gate = new Promise<void>((r) => { release = r; });\nconst app = await openApp('../../App.tsx', { modules: { 'nsh/updater': { downloadUpdate: async () => { await gate; } } } });\nawait app.waitFor('x');\nrelease();\n",
    );
    assert.match(runGate(), /reentrantMockWait=0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
