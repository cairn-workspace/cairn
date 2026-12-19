import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeFixtureFingerprint,
  isCacheValid,
  shouldUseCache,
  writeFingerprint,
} from './e2e-web-server.mjs';

test('shouldUseCache disables cache in CI or when CAIRN_E2E_NO_CACHE is set', () => {
  assert.equal(shouldUseCache({}), true);
  assert.equal(shouldUseCache({ CI: 'true' }), false);
  assert.equal(shouldUseCache({ CI: '1' }), false);
  assert.equal(shouldUseCache({ CAIRN_E2E_NO_CACHE: '1' }), false);
});

test('isCacheValid requires both index.html and matching fingerprint stamp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-cache-test-'));
  try {
    assert.equal(isCacheValid({ distDir: dir, fingerprint: 'abc' }), false);
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    assert.equal(isCacheValid({ distDir: dir, fingerprint: 'abc' }), false);
    writeFingerprint({ distDir: dir, fingerprint: 'abc' });
    assert.equal(isCacheValid({ distDir: dir, fingerprint: 'abc' }), true);
    assert.equal(isCacheValid({ distDir: dir, fingerprint: 'def' }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeFixtureFingerprint changes when source content changes', () => {
  const repo = mkdtempSync(join(tmpdir(), 'e2e-fp-test-'));
  try {
    mkdirSync(join(repo, 'apps/web/src'), { recursive: true });
    writeFileSync(join(repo, 'apps/web/src/main.ts'), 'console.log(1);\n');
    const fp1 = computeFixtureFingerprint(repo);
    writeFileSync(join(repo, 'apps/web/src/main.ts'), 'console.log(2);\n');
    const fp2 = computeFixtureFingerprint(repo);
    assert.notEqual(fp1, fp2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
