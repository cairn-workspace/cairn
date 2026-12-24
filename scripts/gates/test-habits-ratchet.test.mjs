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
