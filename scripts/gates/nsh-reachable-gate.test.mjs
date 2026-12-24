import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateReachabilityRatchet, findUnreachableNshFiles } from './nsh-reachable-gate.mjs';

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsh-reach-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

test('flags orphan apps/nsh/src module imported only by scripts/testing', () => {
  const dir = makeTempRepo({
    'apps/nsh/App.tsx': 'export function App() { return null; }\n',
    'apps/nsh/src/mobile/orphan.ts': 'export const value = 1;\n',
    'scripts/testing/orphan.test.mjs': 'import "../../apps/nsh/src/mobile/orphan.ts";\n',
  });
  try {
    const unreachable = findUnreachableNshFiles(dir);
    assert.deepEqual(unreachable, ['apps/nsh/src/mobile/orphan.ts']);
    const res = evaluateReachabilityRatchet(unreachable, []);
    assert.equal(res.ok, false);
    assert.deepEqual(res.added, ['apps/nsh/src/mobile/orphan.ts']);
    assert.deepEqual(res.stale, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when module is reachable from apps/nsh/App.tsx', () => {
  const dir = makeTempRepo({
    'apps/nsh/App.tsx':
      'import { helper } from "./src/mobile/wired";\nexport function App() { return helper(); }\n',
    'apps/nsh/src/mobile/wired.ts':
      'import { inner } from "./inner";\nexport const helper = () => inner;\n',
    'apps/nsh/src/mobile/inner.ts': 'export const inner = 42;\n',
  });
  try {
    const unreachable = findUnreachableNshFiles(dir);
    assert.deepEqual(unreachable, []);
    assert.deepEqual(evaluateReachabilityRatchet(unreachable, []), {
      ok: true,
      added: [],
      stale: [],
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fails when baseline contains stale entry that is now wired or removed', () => {
  const res = evaluateReachabilityRatchet([], ['apps/nsh/src/mobile/phone-drawer.ts']);
  assert.equal(res.ok, false);
  assert.deepEqual(res.added, []);
  assert.deepEqual(res.stale, ['apps/nsh/src/mobile/phone-drawer.ts']);
});

test('live repository has zero unbaselined unreachable apps/nsh/src files', () => {
  const rootDir = path.resolve(import.meta.dirname, '../..');
  const baseline = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'scripts/gates/nsh-reachable-baseline.json'), 'utf8'),
  );
  const unreachable = findUnreachableNshFiles(rootDir);
  const res = evaluateReachabilityRatchet(unreachable, baseline);
  assert.deepEqual(res, { ok: true, added: [], stale: [] });
});

test('zero-import CI gate: all apps/nsh/src/mobile modules are reachable from App.tsx with zero baseline exemptions', () => {
  const rootDir = path.resolve(import.meta.dirname, '../..');
  const baseline = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'scripts/gates/nsh-reachable-baseline.json'), 'utf8'),
  );
  const mobileBaseline = baseline.filter((f) => f.startsWith('apps/nsh/src/mobile/'));
  assert.deepEqual(mobileBaseline, []);
  const mobileUnreachable = findUnreachableNshFiles(rootDir).filter((f) =>
    f.startsWith('apps/nsh/src/mobile/'),
  );
  assert.deepEqual(mobileUnreachable, []);
});
