import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const NSH_ROOT = join(ROOT, 'apps/nsh');
const SSOT_PATH = join(NSH_ROOT, 'src/lib/storage-keys.ts');

const NON_STORAGE_LITERALS = new Set([
  'cairn.example.com',
  'cairn.dev',
  'cairn.test',
  'cairn.arrow-popover',
  'cairn.date',
  'cairn.dock-badge',
  'cairn.scrollbar',
  'cairn.sheet',
  'cairn.spinner',
  'cairn.switch',
]);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.nsh', 'native']);

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

const RAW_STORAGE_KEY_RE = /(["'`])(cairn\.[a-zA-Z0-9._-]+)\1/g;

test('apps/nsh/src/lib/storage-keys.ts exists as the storage key SSOT', () => {
  assert.equal(existsSync(SSOT_PATH), true, 'expected apps/nsh/src/lib/storage-keys.ts to exist');
  const src = readFileSync(SSOT_PATH, 'utf8');
  assert.ok(src.includes('STORAGE_KEYS'), 'expected STORAGE_KEYS export in storage-keys.ts');
  assert.ok(src.includes('draftStorageKey'), 'expected draftStorageKey helper in storage-keys.ts');
});

test('apps/nsh components and tests ban raw cairn.* storage key string literals', () => {
  const violations = [];
  for (const file of walkTsFiles(NSH_ROOT)) {
    if (file === SSOT_PATH) continue;
    const rel = relative(ROOT, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      for (const match of line.matchAll(RAW_STORAGE_KEY_RE)) {
        const literal = match[2];
        if (NON_STORAGE_LITERALS.has(literal)) continue;
        violations.push(`${rel}:${idx + 1}: "${literal}"`);
      }
    });
  }
  assert.deepEqual(
    violations,
    [],
    `Found raw cairn.* storage key literals outside apps/nsh/src/lib/storage-keys.ts:\n${violations.join('\n')}`,
  );
});
