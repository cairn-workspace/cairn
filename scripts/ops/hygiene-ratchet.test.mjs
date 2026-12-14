import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkDuplicationRatchet, scanCrossFileClones } from './hygiene-ratchet.mjs';

test('hygiene-ratchet catches planted 12-line cross-file clone and passes when deduplicated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-ratchet-'));
  try {
    const srcDir = join(dir, 'apps/server/src');
    mkdirSync(srcDir, { recursive: true });
    const sharedBlock = Array.from(
      { length: 14 },
      (_, i) => `  const step_${i} = computeValue(${i});`,
    ).join('\n');
    writeFileSync(join(srcDir, 'a.ts'), `export function alpha() {\n${sharedBlock}\n}\n`);
    writeFileSync(join(srcDir, 'b.ts'), `export function beta() {\n${sharedBlock}\n}\n`);

    const dirty = checkDuplicationRatchet(dir, { maxCloneWindows12: 0, maxCloneFiles: 0 });
    assert.equal(dirty.ok, false);
    assert.ok(dirty.metrics.crossFileCloneWindows12 >= 1);
    assert.equal(dirty.metrics.filesWithCrossFileClones, 2);

    writeFileSync(
      join(srcDir, 'b.ts'),
      `import { alpha } from './a.js';\nexport const beta = alpha;\n`,
    );
    const clean = scanCrossFileClones(dir);
    assert.equal(clean.crossFileCloneWindows12, 0);
    assert.equal(clean.filesWithCrossFileClones, 0);
    assert.equal(checkDuplicationRatchet(dir, { maxCloneWindows12: 0, maxCloneFiles: 0 }).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
