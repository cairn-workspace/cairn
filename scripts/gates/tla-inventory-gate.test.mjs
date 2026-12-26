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

const ROOT = resolve(import.meta.dirname, '../..');
const RUNTIME_DIR = 'docs/tla/runtime';
const README_PATH = 'docs/tla/README.md';
const MUT_CONSTANT_RE = /\bCONSTANTS?\b[^\n]*\bMut\b/;
const MUT_COMMENT_RE = /(?:\(\*|\*|\b)Mut\b[^\n]*(?:negative control|selects|values|breaks|")/i;

function isWordPresent(haystack, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(haystack);
}

export function checkTlaInventory(rootDir = ROOT) {
  const violations = [];
  const runtimeDir = join(rootDir, RUNTIME_DIR);
  const readmeFile = join(rootDir, README_PATH);

  if (!existsSync(runtimeDir)) {
    return { ok: false, violations: [`missing directory: ${RUNTIME_DIR}`], specCount: 0 };
  }
  if (!existsSync(readmeFile)) {
    return { ok: false, violations: [`missing file: ${README_PATH}`], specCount: 0 };
  }

  const readmeText = readFileSync(readmeFile, 'utf8');
  const entries = readdirSync(runtimeDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const tlaNames = [];
  const cfgFiles = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.tla')) {
      tlaNames.push(entry.name.slice(0, -4));
    } else if (entry.name.endsWith('.cfg')) {
      cfgFiles.push(entry.name);
    }
  }

  if (tlaNames.length === 0) {
    violations.push(`${RUNTIME_DIR} must contain at least one .tla spec`);
  }

  const tlaSet = new Set(tlaNames);
  const variantCfgsBySpec = new Map();

  for (const cfgFile of cfgFiles) {
    const stem = cfgFile.slice(0, -4);
    const dotIndex = stem.indexOf('.');
    const baseName = dotIndex === -1 ? stem : stem.slice(0, dotIndex);
    if (!tlaSet.has(baseName)) {
      violations.push(`orphan cfg without matching .tla spec: ${RUNTIME_DIR}/${cfgFile}`);
      continue;
    }
    if (dotIndex !== -1) {
      const variants = variantCfgsBySpec.get(baseName) ?? [];
      variants.push(cfgFile);
      variantCfgsBySpec.set(baseName, variants);
    }
  }

  for (const name of tlaNames) {
    const baselineCfg = `${name}.cfg`;
    if (!cfgFiles.includes(baselineCfg)) {
      violations.push(
        `missing baseline cfg for ${RUNTIME_DIR}/${name}.tla: expected ${baselineCfg}`,
      );
    }
    if (!isWordPresent(readmeText, name)) {
      violations.push(`${RUNTIME_DIR}/${name}.tla is not listed in ${README_PATH}`);
    }
    const specText = readFileSync(join(runtimeDir, `${name}.tla`), 'utf8');
    if (MUT_CONSTANT_RE.test(specText)) {
      const hasVariantCfg = (variantCfgsBySpec.get(name)?.length ?? 0) > 0;
      const header = specText.split('\n').slice(0, 80).join('\n');
      const hasMutDoc = MUT_COMMENT_RE.test(header);
      if (!hasVariantCfg && !hasMutDoc) {
        violations.push(
          `${RUNTIME_DIR}/${name}.tla declares CONSTANT Mut without a variant .cfg or header documentation of its negative-control values`,
        );
      }
    }
  }

  return { ok: violations.length === 0, violations, specCount: tlaNames.length };
}

function writeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tla-inventory-gate-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('checkTlaInventory passes on current repository', () => {
  const result = checkTlaInventory(ROOT);
  assert.equal(result.ok, true, result.violations.join('\n'));
  assert.ok(result.specCount > 0, 'expected at least one runtime TLA+ spec');
});

test('checkTlaInventory rejects missing baseline cfg, unregistered spec, orphan cfg, and undocumented Mut', () => {
  const tmp = writeFixture({
    'docs/tla/README.md': '- `runtime/` — (`Alpha`, `Gamma`)\n',
    'docs/tla/runtime/Alpha.tla': '---- MODULE Alpha ----\n====\n',
    'docs/tla/runtime/Beta.tla': '---- MODULE Beta ----\n====\n',
    'docs/tla/runtime/Beta.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/Ghost.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/Gamma.tla': '---- MODULE Gamma ----\nCONSTANT Mut\n====\n',
    'docs/tla/runtime/Gamma.cfg': 'SPECIFICATION Spec\n',
  });
  try {
    const result = checkTlaInventory(tmp);
    assert.equal(result.ok, false);
    const joined = result.violations.join('\n');
    assert.match(joined, /missing baseline cfg for docs\/tla\/runtime\/Alpha\.tla/);
    assert.match(joined, /docs\/tla\/runtime\/Beta\.tla is not listed in docs\/tla\/README\.md/);
    assert.match(joined, /orphan cfg without matching \.tla spec: docs\/tla\/runtime\/Ghost\.cfg/);
    assert.match(joined, /Gamma\.tla declares CONSTANT Mut without a variant \.cfg/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkTlaInventory accepts Mut spec with variant cfg or header documentation', () => {
  const tmp = writeFixture({
    'docs/tla/README.md': '- `runtime/` — (`WithVariant`, `WithHeader`)\n',
    'docs/tla/runtime/WithVariant.tla': '---- MODULE WithVariant ----\nCONSTANT Mut\n====\n',
    'docs/tla/runtime/WithVariant.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/WithVariant.badCase.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/WithHeader.tla':
      '---- MODULE WithHeader ----\n\\* Mut selects "none" or a negative control: "skipCheck"\nCONSTANTS Mut\n====\n',
    'docs/tla/runtime/WithHeader.cfg': 'SPECIFICATION Spec\n',
  });
  try {
    const result = checkTlaInventory(tmp);
    assert.equal(result.ok, true, result.violations.join('\n'));
    assert.equal(result.specCount, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
