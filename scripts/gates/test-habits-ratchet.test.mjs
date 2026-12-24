import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findTestHabits, isTestFile, newHabits } from './test-habits-ratchet.mjs';

const habits = (text) => findTestHabits(text, 'a.test.ts').map((one) => one.habit);

for (const [name, line, habit] of [
  ['a page that waits', 'await page.waitForTimeout(500);', 'fixedWait'],
  ['a promise that waits', 'await new Promise((resolve) => setTimeout(resolve, 50));', 'fixedWait'],
  ['a computed wait', 'await sleep(2 * 1000);', 'fixedWait'],
  ['the timers/promises form', 'await setTimeout(20);', 'fixedWait'],
  ['a class name', "expect(row).toHaveClass('bg-red');", 'styleValue'],
  ['a CSS value', "await expect(row).toHaveCSS('width', '12px');", 'styleValue'],
  ['product source', "readFileSync(join(root, 'src/routes/core.ts'), 'utf8');", 'sourceText'],
  ['product source by parts', "readFileSync(join(root, 'src', 'core.ts'));", 'sourceText'],
]) {
  test(`${name} is found, and only there`, () => {
    assert.deepEqual(habits(line), [habit]);
    assert.deepEqual(habits(`// ${line}`), []);
  });
}

test('waiting for a condition, a tick and a fixture are fine', () => {
  assert.deepEqual(
    habits(`
      await vi.waitFor(() => expect(done).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const timer = setTimeout(() => fail('too slow'), 1000);
      readFileSync(join(dir, 'fixtures/page.html'));
    `),
    [],
  );
});

test('an old habit may stay, one more may not, and moving it to a new file may not', () => {
  const old = { 'a.test.ts': [{ habit: 'fixedWait', line: 3 }] };
  const baseline = { 'a.test.ts': { fixedWait: 1 } };
  assert.deepEqual(newHabits(old, baseline), []);
  assert.deepEqual(newHabits({}, baseline), []);
  assert.equal(newHabits({ 'b.test.ts': old['a.test.ts'] }, baseline).length, 1);
  const more = { 'a.test.ts': [...old['a.test.ts'], { habit: 'fixedWait', line: 9 }] };
  assert.deepEqual(newHabits(more, baseline), [
    { file: 'a.test.ts', habit: 'fixedWait', allowed: 1, lines: [3, 9] },
  ]);
});

test('repository rules in scripts/gates may read source', () => {
  assert.equal(isTestFile('scripts/gates/x.test.mjs'), false);
  assert.equal(isTestFile('apps/server/test/x.test.ts'), true);
  assert.equal(isTestFile('apps/server/src/x.ts'), false);
});

test('end-to-end negative controls: adding any of the 3 forbidden patterns fails the gate, removing passes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const gateScript = resolve(import.meta.dirname, 'test-habits-ratchet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'cairn-habits-neg-'));
  try {
    mkdirSync(join(root, 'scripts/gates'), { recursive: true });
    mkdirSync(join(root, 'apps/server/test'), { recursive: true });
    writeFileSync(join(root, 'scripts/gates/test-habits-baseline.json'), '{}\n');
    const cleanFile = join(root, 'apps/server/test/sample.test.ts');
    writeFileSync(cleanFile, 'export const ok = true;\n');
    execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'pipe' });

    const runGate = () =>
      execFileSync(process.execPath, [gateScript, '--root', root, '--min-files', '1'], {
        stdio: 'pipe',
      });

    runGate();

    for (const [label, badLine] of [
      ['fixedWait', 'await page.waitForTimeout(250);\n'],
      ['styleValue', "expect(row).toHaveClass('active');\n"],
      ['sourceText', "readFileSync(join(root, 'src/routes/core.ts'), 'utf8');\n"],
    ]) {
      writeFileSync(cleanFile, badLine);
      assert.throws(() => runGate(), `expected ${label} negative control to fail gate`);
      writeFileSync(cleanFile, 'export const ok = true;\n');
      runGate();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
