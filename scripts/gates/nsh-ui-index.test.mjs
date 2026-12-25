import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GENERATOR = path.join(REPO_ROOT, 'apps', 'nsh', 'scripts', 'generate-ui-index.mjs');
const INDEX_PATH = path.join(REPO_ROOT, 'apps', 'nsh', 'ui-index.json');

test('ui-index.json matches generated single-source output', () => {
  const out = execFileSync(process.execPath, [GENERATOR, '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(out, /up to date/);

  const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
  assert.equal(index.schemaVersion, 1);
  assert.ok(Array.isArray(index.pages) && index.pages.length > 0);
  assert.ok(index.tokens && typeof index.tokens === 'object');
  assert.ok(index.uiComponents && Object.keys(index.uiComponents).length > 0);
  assert.ok(Array.isArray(index.ruleSections) && index.ruleSections.length > 0);
});
