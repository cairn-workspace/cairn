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
import path from 'node:path';
import test from 'node:test';

const GATES_DIR = path.resolve(import.meta.dirname);
const REPO_ROOT = path.resolve(GATES_DIR, '../..');

const HELPER_LIBS = new Set([
  'dune-slot-ast.mjs',
  'generate-feature-map.mjs',
  'pull-request-texts.mjs',
]);

const DOC_PATH_RE =
  /(?:apps\/[A-Za-z0-9._/-]+\/AGENTS\.md|infra\/[A-Za-z0-9._/-]+\/AGENTS\.md|docs\/[A-Za-z0-9._/-]+\.md|ARCHITECTURE\.md|AGENTS\.md)/g;

export function extractDocPointers(sourceText) {
  return [...new Set(sourceText.match(DOC_PATH_RE) ?? [])];
}

export function checkGateDocPointers({
  repoRoot = REPO_ROOT,
  gatesDir = path.join(repoRoot, 'scripts/gates'),
  helperLibs = HELPER_LIBS,
} = {}) {
  const failures = [];
  const entries = readdirSync(gatesDir).sort();
  for (const name of entries) {
    if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue;
    if (helperLibs.has(name)) continue;
    const text = readFileSync(path.join(gatesDir, name), 'utf8');
    const pointers = extractDocPointers(text);
    if (pointers.length === 0) {
      failures.push(`${name}: missing authoritative doc pointer (e.g. AGENTS.md or docs/...)`);
      continue;
    }
    const existing = pointers.filter((rel) => existsSync(path.join(repoRoot, rel)));
    if (existing.length === 0) {
      failures.push(`${name}: doc pointer(s) do not exist in repo: ${pointers.join(', ')}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

test('negative controls: rejects gate missing doc pointer or pointing to deleted doc', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cairn-gate-doc-ptr-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(path.join(tmp, 'scripts/gates'), { recursive: true });
  writeFileSync(path.join(tmp, 'AGENTS.md'), '# Cairn\n');

  writeFileSync(path.join(tmp, 'scripts/gates/no-doc-gate.mjs'), 'console.error("FAIL");\n');
  writeFileSync(
    path.join(tmp, 'scripts/gates/deleted-doc-gate.mjs'),
    'console.error("FAIL see docs/ops/deleted-guide.md");\n',
  );
  writeFileSync(
    path.join(tmp, 'scripts/gates/valid-gate.mjs'),
    'console.error("FAIL see AGENTS.md");\n',
  );

  const res = checkGateDocPointers({ repoRoot: tmp });
  assert.equal(res.ok, false);
  assert.equal(res.failures.length, 2);
  assert.match(res.failures[0], /deleted-doc-gate\.mjs.*docs\/ops\/deleted-guide\.md/);
  assert.match(res.failures[1], /no-doc-gate\.mjs.*missing authoritative doc pointer/);
});

test('every non-helper gate in scripts/gates/*.mjs references an existing authoritative doc path', () => {
  const res = checkGateDocPointers();
  assert.deepEqual(
    res.failures,
    [],
    `Gates missing valid doc pointers:\n${res.failures.join('\n')}`,
  );
});
