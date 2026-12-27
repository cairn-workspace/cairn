import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const GATES_DIR = resolve(import.meta.dirname);
const HELPER_ALLOWLIST = new Set(['generate-feature-map.mjs', 'pull-request-texts.mjs']);
const DOC_POINTER_RE = /(?:(?:apps\/[a-z0-9_-]+\/)?AGENTS\.md|docs\/[a-zA-Z0-9_./-]+\.md)/g;

export function extractDocPointers(source) {
  return [...new Set(String(source ?? '').match(DOC_POINTER_RE) ?? [])];
}

export function evaluateGateDocPointers(repoRoot, gatesDir) {
  const files = readdirSync(gatesDir)
    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !HELPER_ALLOWLIST.has(f))
    .sort();
  const missing = [];
  const broken = [];
  for (const file of files) {
    const content = readFileSync(join(gatesDir, file), 'utf8');
    const pointers = extractDocPointers(content);
    if (pointers.length === 0) {
      missing.push(file);
      continue;
    }
    const existing = pointers.filter((docPath) => existsSync(join(repoRoot, docPath)));
    if (existing.length === 0) {
      broken.push({ file, pointers });
    }
    for (const docPath of pointers) {
      if (!existsSync(join(repoRoot, docPath))) {
        broken.push({ file, pointers: [docPath] });
      }
    }
  }
  return {
    ok: missing.length === 0 && broken.length === 0,
    scanned: files.length,
    missing,
    broken,
  };
}

test('negative control: fails when a gate lacks a doc pointer or points to a deleted doc path', () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-doc-pointer-'));
  try {
    mkdirSync(join(root, 'scripts/gates'), { recursive: true });
    mkdirSync(join(root, 'docs/ops'), { recursive: true });
    writeFileSync(join(root, 'docs/ops/landing.md'), '# Landing\n');
    writeFileSync(
      join(root, 'scripts/gates/good-gate.mjs'),
      'console.error("FAIL: see docs/ops/landing.md");\n',
    );
    writeFileSync(
      join(root, 'scripts/gates/missing-doc-gate.mjs'),
      'console.error("FAIL: something broke");\n',
    );
    writeFileSync(
      join(root, 'scripts/gates/deleted-doc-gate.mjs'),
      'console.error("FAIL: see docs/ops/deleted-never-existed.md");\n',
    );

    const res = evaluateGateDocPointers(root, join(root, 'scripts/gates'));
    assert.equal(res.ok, false);
    assert.deepEqual(res.missing, ['missing-doc-gate.mjs']);
    assert.equal(
      res.broken.some((item) => item.file === 'deleted-doc-gate.mjs'),
      true,
    );

    rmSync(join(root, 'scripts/gates/missing-doc-gate.mjs'));
    rmSync(join(root, 'scripts/gates/deleted-doc-gate.mjs'));
    const passRes = evaluateGateDocPointers(root, join(root, 'scripts/gates'));
    assert.equal(passRes.ok, true);
    assert.equal(passRes.scanned, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every non-helper gate in scripts/gates/ references an existing authoritative repo doc', () => {
  const res = evaluateGateDocPointers(REPO_ROOT, GATES_DIR);
  assert.equal(res.scanned >= 25, true, `expected >= 25 gate scripts, got ${res.scanned}`);
  assert.deepEqual(
    res.missing,
    [],
    `Gate scripts missing an authoritative doc pointer (see docs/ops/verification-3-layer.md): ${res.missing.join(', ')}`,
  );
  assert.deepEqual(
    res.broken,
    [],
    `Gate scripts referencing non-existent doc path(s): ${JSON.stringify(res.broken)}`,
  );
});
