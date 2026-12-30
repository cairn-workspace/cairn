import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

function isWordPresent(haystack, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(haystack);
}

function extractReferencedMutValues(specText) {
  const values = new Set();
  for (const m of specText.matchAll(/\bMut\s*(?:=|#)\s*"([^"]+)"/g)) {
    if (m[1] !== 'none') values.add(m[1]);
  }
  for (const m of specText.matchAll(/\bMut\s*\\(?:in|notin)\s*\{([^}]+)\}/g)) {
    for (const q of m[1].matchAll(/"([^"]+)"/g)) {
      if (q[1] !== 'none') values.add(q[1]);
    }
  }
  return [...values].sort();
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
      const variants = variantCfgsBySpec.get(name) ?? [];
      if (variants.length === 0) {
        violations.push(
          `${RUNTIME_DIR}/${name}.tla declares CONSTANT Mut without any variant .cfg negative control`,
        );
      } else {
        const coveredMuts = new Set();
        for (const variantCfg of variants) {
          const cfgText = readFileSync(join(runtimeDir, variantCfg), 'utf8');
          const match = cfgText.match(/\bMut\s*=\s*"([^"]+)"/);
          if (match) coveredMuts.add(match[1]);
        }
        const missingMuts = extractReferencedMutValues(specText).filter(
          (val) => !coveredMuts.has(val),
        );
        if (missingMuts.length > 0) {
          violations.push(
            `${RUNTIME_DIR}/${name}.tla has unwired Mut negative controls missing variant .cfg: ${missingMuts.join(', ')}`,
          );
        }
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

test('checkTlaInventory rejects missing baseline cfg, unregistered spec, orphan cfg, and unwired Mut controls', () => {
  const tmp = writeFixture({
    'docs/tla/README.md': '- `runtime/` — (`Alpha`, `Gamma`, `Delta`, `Epsilon`)\n',
    'docs/tla/runtime/Alpha.tla': '---- MODULE Alpha ----\n====\n',
    'docs/tla/runtime/Beta.tla': '---- MODULE Beta ----\n====\n',
    'docs/tla/runtime/Beta.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/Ghost.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/Gamma.tla': '---- MODULE Gamma ----\nCONSTANT Mut\n====\n',
    'docs/tla/runtime/Gamma.cfg': 'SPECIFICATION Spec\n',
    'docs/tla/runtime/Delta.tla':
      '---- MODULE Delta ----\n\\* Mut selects "none" or "skipCheck"\nCONSTANTS Mut\nNext == Mut = "skipCheck"\n====\n',
    'docs/tla/runtime/Delta.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "none"\n',
    'docs/tla/runtime/Epsilon.tla':
      '---- MODULE Epsilon ----\nCONSTANTS Mut\nNext == Mut = "badA" \\/ Mut = "badB"\n====\n',
    'docs/tla/runtime/Epsilon.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "none"\n',
    'docs/tla/runtime/Epsilon.badA.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "badA"\n',
  });
  try {
    const result = checkTlaInventory(tmp);
    assert.equal(result.ok, false);
    const joined = result.violations.join('\n');
    assert.match(joined, /missing baseline cfg for docs\/tla\/runtime\/Alpha\.tla/);
    assert.match(joined, /docs\/tla\/runtime\/Beta\.tla is not listed in docs\/tla\/README\.md/);
    assert.match(joined, /orphan cfg without matching \.tla spec: docs\/tla\/runtime\/Ghost\.cfg/);
    assert.match(joined, /Gamma\.tla declares CONSTANT Mut without any variant \.cfg/);
    assert.match(joined, /Delta\.tla declares CONSTANT Mut without any variant \.cfg/);
    assert.match(
      joined,
      /Epsilon\.tla has unwired Mut negative controls missing variant \.cfg: badB/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkTlaInventory accepts Mut spec when all referenced negative controls have variant cfgs', () => {
  const tmp = writeFixture({
    'docs/tla/README.md': '- `runtime/` — (`WithVariant`)\n',
    'docs/tla/runtime/WithVariant.tla':
      '---- MODULE WithVariant ----\nCONSTANT Mut\nNext == Mut = "badCase"\n====\n',
    'docs/tla/runtime/WithVariant.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "none"\n',
    'docs/tla/runtime/WithVariant.badCase.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "badCase"\n',
  });
  try {
    const result = checkTlaInventory(tmp);
    assert.equal(result.ok, true, result.violations.join('\n'));
    assert.equal(result.specCount, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('docs/tla is the sole location for tracked .tla/.cfg files and legacy skill model dirs are removed', () => {
  for (const oldModelDir of [
    '.agents/skills/verify-merge-gate/model',
    '.agents/skills/verify-step-claim/model',
  ]) {
    assert.equal(existsSync(join(ROOT, oldModelDir)), false, `${oldModelDir} should be moved`);
  }
  for (const suite of ['runtime', 'merge-gate', 'step-claim']) {
    const suiteDir = join(ROOT, 'docs/tla', suite);
    assert.equal(existsSync(suiteDir), true, `${suiteDir} should exist`);
    const files = readdirSync(suiteDir);
    assert.ok(
      files.some((f) => f.endsWith('.tla')),
      `${suite} should contain .tla files`,
    );
    assert.ok(
      files.some((f) => f.endsWith('.cfg')),
      `${suite} should contain .cfg files`,
    );
  }
  const strayTla = execFileSync('git', ['ls-files', '-z', '*.tla', '*.cfg'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((rel) => rel && !rel.startsWith('docs/tla/'));
  assert.deepEqual(strayTla, []);
});
