import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const ROOT = join(import.meta.dirname, '../../..');
const WORKFLOWS = join(ROOT, '.github/workflows');
const SCRIPT_PATH =
  /(?:(?:apps|packages)\/[A-Za-z0-9_-]+\/)?scripts[\\/][A-Za-z0-9_.\\/-]*\.(?:mjs|sh|ps1)/g;

test('every script a workflow runs exists at the path the workflow names', () => {
  const missing = [];
  for (const name of readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml'))) {
    const text = readFileSync(join(WORKFLOWS, name), 'utf8');
    for (const raw of new Set(text.match(SCRIPT_PATH) ?? [])) {
      const path = raw.replaceAll('\\', '/');
      if (!existsSync(join(ROOT, path))) missing.push(`${name}: ${path}`);
    }
  }
  assert.deepEqual(missing, []);
});
