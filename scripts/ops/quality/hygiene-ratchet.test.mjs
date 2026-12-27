import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { clonesIn, compareClones, compareExports, DEBT_FILE } from './hygiene-ratchet.mjs';

const ROOTS = ['apps/server', 'apps/daemon', 'apps/nsh', 'packages/shared', 'packages/oar-runtime'];

function clonesOf(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-ratchet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const root of ROOTS) mkdirSync(join(dir, root, 'src'), { recursive: true });
  for (const [name, source] of Object.entries(files))
    writeFileSync(join(dir, 'apps/server/src', name), source);
  return clonesIn(dir);
}

const block = Array.from({ length: 12 }, (_, i) => `  const step_${i} = computeValue(${i});`).join(
  '\n',
);
const PAIR = 'apps/server/src/a.ts + apps/server/src/b.ts';
const listed = {
  files: ['apps/server/src/b.ts', 'apps/server/src/a.ts'],
  windows: 1,
  priority: 'p2',
  reason: 'why',
};

test('code repeated in two files is found and named, and a shared list of imports is not', (t) => {
  const repeated = clonesOf(t, { 'a.ts': `${block}\n`, 'b.ts': `let b;\n${block}\n` });
  assert.deepEqual([...repeated], [[PAIR, 1]]);
  const names = Array.from({ length: 20 }, (_, i) => `  importedThingNumber${i},`).join('\n');
  const imports = `import {\n${names}\n} from './c.js';\n`;
  assert.equal(clonesOf(t, { 'a.ts': `${imports}a();\n`, 'b.ts': `${imports}b();\n` }).size, 0);
});

test('a duplicate has to be on the list with a reason, and leaves the list when it is gone', () => {
  assert.deepEqual(compareClones(new Map([[PAIR, 1]]), [listed]), []);
  assert.match(compareClones(new Map([[PAIR, 1]]), [])[0], /new duplicated code/);
  assert.match(compareClones(new Map([[PAIR, 2]]), [listed])[0], /more duplicated code/);
  assert.match(compareClones(new Map(), [listed])[0], /less duplicated code/);
  assert.match(compareClones(new Map([[PAIR, 1]]), [{ ...listed, reason: '' }])[0], /reason/);
});

test('a new unused export is refused even when an old one goes at the same time', () => {
  const errors = compareExports(new Map([['a.ts', ['fresh']]]), { 'a.ts': ['old'] });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /new export that no production code uses: a\.ts: fresh/);
  assert.match(errors[1], /take it off the list: a\.ts: old/);
  assert.deepEqual(compareExports(new Map([['a.ts', ['old']]]), { 'a.ts': ['old'] }), []);
});

test('services/machines and agent-turn-kernel carry no remaining unused exports in hygiene debt', () => {
  const debt = JSON.parse(readFileSync(resolve(process.cwd(), DEBT_FILE), 'utf8'));
  const remaining = Object.keys(debt.unusedExports).filter(
    (file) =>
      file.startsWith('apps/server/src/services/machines/') ||
      file === 'apps/server/src/services/oar/agent-turn-kernel.ts',
  );
  assert.deepEqual(remaining, []);
});

test('apps/daemon carries no remaining unused exports in hygiene debt', () => {
  const debt = JSON.parse(
    readFileSync(join(process.cwd(), 'scripts/ops/quality/hygiene-debt.json'), 'utf8'),
  );
  const daemonFiles = Object.keys(debt.unusedExports ?? {}).filter((file) =>
    file.startsWith('apps/daemon/'),
  );
  assert.deepEqual(daemonFiles, []);
});
