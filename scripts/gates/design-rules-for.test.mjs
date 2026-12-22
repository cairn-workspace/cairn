import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  deadScopePrefixes,
  loadBlocks,
  parseRuleSection,
  selectBlocks,
} from './design-rules-for.mjs';

const run = (...args) =>
  execFileSync('node', ['scripts/gates/design-rules-for.mjs', ...args], { encoding: 'utf8' });
const ids = (blocks) => blocks.flatMap((block) => block.rows.map((row) => row.id));

test('a Coordinator chat file gets conversation, process, human-checked foundation rows, and T5 by default', () => {
  const blocks = selectBlocks(['apps/web/src/coordinator/chief-question.tsx']);
  const got = ids(blocks);
  for (const id of ['P2', 'P7', 'V1', 'T4', 'T5', 'C14', 'C11']) {
    assert.ok(got.includes(id), `${id} should apply to apps/web/src/coordinator/`);
  }
  for (const id of ['V3', 'V33', 'A3', 'C20', 'C22', 'L2', 'L9', 'C9']) {
    assert.ok(!got.includes(id), `${id} should not apply by default`);
  }
  const allGot = ids(
    selectBlocks(['apps/web/src/coordinator/chief-question.tsx'], undefined, { all: true }),
  );
  for (const id of ['P2', 'P7', 'V3', 'V33', 'T4', 'C14', 'C11', 'A3', 'P3', 'T1']) {
    assert.ok(allGot.includes(id), `${id} should apply with --all`);
  }
});

test('a settings file gets the settings rows and not the conversation ones', () => {
  const got = ids(
    selectBlocks(['apps/web/src/resources/providers-page.tsx'], undefined, { all: true }),
  );
  for (const id of ['C20', 'C22', 'V5', 'T4', 'P3', 'P7', 'V33']) {
    assert.ok(got.includes(id), `${id} missing`);
  }
  for (const id of ['C14', 'C16', 'L2', 'C9']) {
    assert.ok(!got.includes(id), `${id} leaked`);
  }
});

test('menu and overlay files get the shared rows and no surface rows', () => {
  const got = ids(
    selectBlocks(['apps/web/src/components/menu-keys.tsx'], undefined, { all: true }),
  );
  assert.ok(got.includes('V3') && got.includes('A3'));
  assert.ok(!got.includes('C14') && !got.includes('L2') && !got.includes('C20'));
});

test('a sidebar file gets the L rows; a settings file gets only the shared rows', () => {
  const sidebar = ids(selectBlocks(['apps/web/src/board/sidebar.tsx'], undefined, { all: true }));
  assert.ok(sidebar.includes('L2') && sidebar.includes('L9'));
  assert.ok(!sidebar.includes('C14'));
  const settings = ids(
    selectBlocks(['apps/web/src/pages/project-settings-page.tsx'], undefined, { all: true }),
  );
  assert.ok(settings.includes('V3'));
  assert.ok(!settings.includes('L2') && !settings.includes('C14'));
});

test('a file outside apps/web selects nothing', () => {
  assert.deepEqual(selectBlocks(['apps/daemon/src/runner.ts', 'packages/shared/src/index.ts']), []);
});

test('several paths union the matching files without duplicating rows', () => {
  const blocks = selectBlocks([
    'apps/web/src/coordinator/chief-root.tsx',
    'apps/web/src/board/sidebar.tsx',
  ]);
  const got = ids(blocks);
  assert.equal(new Set(got).size, got.length);
  assert.ok(got.includes('C14') && got.includes('L9'));
});

test('every Scope prefix is live and the CLI prints rows for a chief path', () => {
  assert.deepEqual(deadScopePrefixes(), []);
  const out = run('apps/web/src/coordinator/chief-question.tsx');
  assert.match(out, /C14/);
  assert.match(out, /T5/);
  assert.doesNotMatch(out, /\| V33 \|/);
  assert.doesNotMatch(out, /\| C20 \||\| C22 \||\| L2 \|/);
  const fullOut = run('--all', 'apps/web/src/coordinator/chief-question.tsx');
  assert.match(fullOut, /\| V33 \|/);
  const empty = run('apps/daemon/src/runner.ts');
  assert.match(empty, /No design rules scoped to/);
});

test('the CLI prints the id index and resolves an id to its owning file', () => {
  assert.match(run('--ids'), /C14\tapps\/web\/design\/surfaces\/conversation\.md/);
  const out = run('C14');
  assert.match(out, /conversation\.md/);
  assert.match(out, /\| C14 \|/);
});

test('rule tables stay well-formed: one Scope line, ids unique, table headers present', () => {
  for (const block of loadBlocks()) {
    assert.ok(block.scope.length > 0, `${block.file} has a ## Rules section without a Scope line`);
    assert.ok(block.rows.length > 0, `${block.file} has an empty ## Rules table`);
  }
  const all = ids(loadBlocks());
  assert.equal(new Set(all).size, all.length, 'a rule id appears in two files');
});

test('parseRuleSection reads scope and rows', () => {
  const parsed = parseRuleSection(
    '# x\n\n## Rules\n\nScope: `apps/web/src/coordinator/` `apps/web/e2e/chief-`\n\n| Id | Rule | Check |\n|---|---|---|\n| C1 | r | M |\n\n## Other\n',
  );
  assert.deepEqual(parsed?.scope, ['apps/web/src/coordinator/', 'apps/web/e2e/chief-']);
  assert.deepEqual(
    parsed?.rows.map((row) => row.id),
    ['C1'],
  );
  assert.equal(parseRuleSection('# x\n\n## Other\n'), null);
});
