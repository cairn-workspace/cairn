import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { classifyChanges } from '../ops/ci/classify-changes.mjs';
import {
  checkNshSharedImportBoundary,
  checkReverseDepClosure,
  runCiRoutingBoundaryGate,
} from './ci-routing-boundary-gate.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

function writeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ci-routing-gate-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('ci-routing-boundary-gate passes on current repository', () => {
  const result = runCiRoutingBoundaryGate(ROOT);
  assert.equal(result.ok, true, result.violations.join('\n'));
  assert.ok(result.nsh.scannedFiles > 0);
  assert.ok(result.nsh.reachableSharedCount > 0);
});

test('negative control: direct apps/nsh import of packages/shared/src/node fails boundary gate', (t) => {
  const tmp = writeFixture({
    'apps/nsh/src/leak.ts': "import { x } from '../../../packages/shared/src/node/foo';\n",
    'packages/shared/src/node/foo.ts': 'export const x = 1;\n',
  });
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const res = checkNshSharedImportBoundary({ rootDir: tmp });
  assert.equal(res.ok, false);
  assert.match(res.violations.join('\n'), /packages\/shared\/src\/node\/foo\.ts/);
});

test('negative control: transitive apps/nsh import through models into roles fails boundary gate', (t) => {
  const tmp = writeFixture({
    'apps/nsh/src/view.ts': "import { m } from '../../../packages/shared/src/models/a';\n",
    'packages/shared/src/models/a.ts': "export { m } from '../roles/b.js';\n",
    'packages/shared/src/roles/b.ts': 'export const m = 1;\n',
  });
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const res = checkNshSharedImportBoundary({ rootDir: tmp });
  assert.equal(res.ok, false);
  assert.match(res.violations.join('\n'), /packages\/shared\/src\/roles\/b\.ts/);
});

test('negative control: broken classifier narrowing shared/src to single package fails reverse-dep closure', () => {
  const brokenClassifier = ({ changedFiles, eventName }) => {
    const base = classifyChanges({ changedFiles, eventName });
    if (changedFiles.some((f) => f.startsWith('packages/shared/src/'))) {
      return { ...base, 'vitest-scope': 'packages/shared/' };
    }
    return base;
  };
  const res = checkReverseDepClosure({ rootDir: ROOT, classifier: brokenClassifier });
  assert.equal(res.ok, false);
  assert.match(res.violations.join('\n'), /missing reverse dependent apps\/server\//);
  assert.match(res.violations.join('\n'), /missing reverse dependent apps\/daemon\//);
});
